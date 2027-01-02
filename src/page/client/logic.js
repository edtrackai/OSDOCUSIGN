import { language, words } from './words.js';

/** @typedef {import('../../contract/model.js').PageInfo} PageInfo */
/** @typedef {import('../../contract/model.js').FieldInput} FieldInput */

/** @param {ArrayBuffer} bytes */
export async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
}

// These limits are checked against the contract in the page tests.
const boxSizes = { signature: [60, 18, 300, 120], initials: [30, 10, 150, 40], checkbox: [8, 8, 40, 40], blank: [20, 8, 800, 800], answer: [20, 8, 800, 800] };
const sizesOf = type => boxSizes[type] ?? [40, 10, 300, 40];
export const boxMinimum = type => { const [width, height] = sizesOf(type); return { width, height }; };
export const boxLimit = type => { const [, , width, height] = sizesOf(type); return { width, height }; };

export function overlappingBoxes(fields) {
  for (const [index, box] of fields.entries()) {
    for (let previous = 0; previous < index; previous++) {
      const other = fields[previous];
      if (box.page === other.page && box.x < other.x + other.width && other.x < box.x + box.width &&
          box.y < other.y + other.height && other.y < box.y + box.height) return [index, previous];
    }
  }
  return null;
}

/** @param {FieldInput} box @param {PageInfo} page */
export function fitBox(box, page) {
  const limit = boxLimit(box.type);
  const minimum = boxMinimum(box.type);
  const width = Math.min(page.widthPt, limit.width, Math.max(minimum.width, box.width));
  const height = Math.min(page.heightPt, limit.height, Math.max(minimum.height, box.height));
  let x = Math.max(0,Math.min(page.widthPt-width,box.x)), y = Math.max(0,Math.min(page.heightPt-height,box.y));
  if (x+width>page.widthPt) x=Math.max(0,x-1e-7);
  if (y+height>page.heightPt) y=Math.max(0,y-1e-7);
  return {...box,width,height,x,y};
}

/** @param {number} x @param {number} y @param {{left:number,top:number,width:number,height:number}} rect @param {PageInfo} page */
export function point(x, y, rect, page) {
  return { x: (x - rect.left) / rect.width * page.widthPt, y: (y - rect.top) / rect.height * page.heightPt };
}

/** @param {Pick<FieldInput,'x'|'y'|'width'|'height'>} box @param {PageInfo} page */
export function percentages(box, page) {
  return { left: box.x / page.widthPt * 100, top: box.y / page.heightPt * 100,
    width: box.width / page.widthPt * 100, height: box.height / page.heightPt * 100 };
}

const knownErrors = new Set(['link_invalid','not_your_turn','invalid_state','field_out_of_bounds','hash','unavailable','rate_limited','invalid_request','connection','document_unreadable',
  'document_too_large','not_ready','not_found','invalid_json','document_not_opened']);
/** @param {unknown} code */
export const errorMessage = code => words('errors.' + (knownErrors.has(code) ? code : 'other'));

export function singleAction() {
  let active = false;
  return async function run(work) {
    if (active) return;
    active = true;
    try { return await work(); }
    finally { active = false; }
  };
}

/** @param {FieldInput} box @param {PageInfo} page @param {{x:number,y:number}} delta @param {'move'|'resize'} mode */
export function dragBox(box, page, delta, mode) {
  const limit = boxLimit(box.type);
  if (mode === 'move') return fitBox({ ...box, x: box.x + delta.x, y: box.y + delta.y }, page);
  return fitBox({...box,width:Math.min(limit.width,page.widthPt-box.x,Math.max(boxMinimum(box.type).width,box.width+delta.x)),height:Math.min(limit.height,page.heightPt-box.y,Math.max(boxMinimum(box.type).height,box.height+delta.y))},page);
}

// Try free candidate positions inside the visible part of the page.
export function freeBox(box, page, fields, visible) {
  const minimum = boxMinimum(box.type);
  if(page.widthPt<minimum.width||page.heightPt<minimum.height)return null;
  const candidate = fitBox(box,page);
  const others = fields.filter(field => field.page === box.page);
  const region=visible;
  const xs = [Math.max(0,region.x+12), ...others.map(o=>o.x+o.width+4), Math.max(0,region.x)];
  const ys = [Math.max(0,region.y+12), ...others.map(o=>o.y+o.height+4), Math.max(0,region.y)];
  for (const y of ys) for (const x of xs) {
    const proposed = fitBox({...candidate,x,y},page);
    if (proposed.x < region.x || proposed.y < region.y || proposed.x+proposed.width>region.x+region.width || proposed.y+proposed.height>region.y+region.height) continue;
    if (!others.some(other=>proposed.x<other.x+other.width&&other.x<proposed.x+proposed.width&&proposed.y<other.y+other.height&&other.y<proposed.y+proposed.height)) return proposed;
  }
  return null;
}

export function sameName(a,b) {
  const fold = text => text.normalize('NFKC').toLowerCase().replace(/[\s\p{White_Space}]+/gu,' ').trim();
  return fold(a) === fold(b);
}

export function printableTime(value) {
  return new Date(value).toLocaleString(language(),{dateStyle:'medium',timeStyle:'short',timeZone:'UTC',numberingSystem:'latn'}) + ' UTC';
}

export function saveBytes(bytes,name,type='application/pdf') {
  const url=URL.createObjectURL(new Blob([bytes],{type}));
  const link=document.createElement('a');
  link.href=url;
  link.download=name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}

export async function verifyFile(bytes,size,hash) {
  if(bytes.byteLength!==size||await sha256(bytes)!==hash)throw {code:'hash'};
  return bytes;
}

// Match the PDF engine's drawnSignatureLimits at the smallest permitted box.
export const drawnSignatureLimits = Object.freeze({minStrength:128,minDarkPixels:2,minAreaPt2:0.4,minSpanPt:4});
export function drawingMeetsLimits({data,width,height}) {
  const penLuminance=0.2126*70+0.7152*110+0.0722*220;
  let darkPixels=0,minX=width,minY=height,maxX=-1,maxY=-1;
  for(let i=0;i<data.length;i+=4){
    const luminance=0.2126*data[i]+0.7152*data[i+1]+0.0722*data[i+2];
    const strength=Math.round(data[i+3]*Math.min(1,(255-luminance)/(255-penLuminance)));
    if(strength<drawnSignatureLimits.minStrength)continue;
    const pixel=i/4,x=pixel%width,y=Math.floor(pixel/width);
    darkPixels++;minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);
  }
  const minimum=boxMinimum('signature'),scale=Math.min(minimum.width/width,minimum.height/height);
  return darkPixels>=drawnSignatureLimits.minDarkPixels && darkPixels*scale*scale>=drawnSignatureLimits.minAreaPt2 && Math.max(maxX-minX+1,maxY-minY+1)*scale>=drawnSignatureLimits.minSpanPt;
}
