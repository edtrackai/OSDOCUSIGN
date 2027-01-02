import { words } from './words.js';

/** @param {number} total */
export function readingProgress(total, restored = []) {
  const read = new Set((Array.isArray(restored)?restored:[]).filter(n => Number.isInteger(n) && n >= 1 && n <= total));
  let incomplete = false;
  return {
    /** @param {number} number @param {boolean} complete */
    record(number, complete) {
      if (complete && !incomplete) read.add(number);
      else read.delete(number);
    },
    invalidate() { incomplete = true; read.clear(); },
    reset() { incomplete = false; read.clear(); },
    snapshot() { return [...read].sort((a,b) => a-b); },
    nextUnread(current) {
      for (let i=1;i<=total;i++) {
        const number=(current+i-1)%total+1;
        if (!read.has(number)) return number;
      }
      return null;
    },
    get remaining() { return total - read.size; },
    get incomplete() { return incomplete; },
  };
}

/** @param {number} current @param {number} total @param {boolean} loading @param {boolean} failed */
export function navigationState(current, total, loading, failed) {
  return { previous: !loading && current > 1, next: !loading && current < total, retry: !loading && failed };
}

/** What is missing, in the order of the page. `step` says where it is done. @param {number} remaining @param {number} total @param {boolean} signature @param {boolean} consent @param {boolean} busy */
export function signingRequirements(remaining, total, signature, consent, busy) {
  if (busy) return [{ step: 'busy', message: words('signing.sending') }];
  const messages = [];
  if (remaining) messages.push({ step: 'read', message: words(remaining < total ? 'step.read_more' : 'step.read', { count: remaining }) });
  if (!signature) messages.push({ step: 'sign', message: words('step.add_signature') });
  if (!consent) messages.push({ step: 'agree', message: words('step.agree') });
  return messages;
}

/** A refusal of a later attempt does not resolve an earlier uncertain one. */
export function mutationOutcome(restored=[]) {
  const uncertain = new Set(restored.filter(action=>['submitSignature','decline'].includes(action)));
  return {
    snapshot() {return [...uncertain];},
    failure(action, code) {
      if (['connection','unknown','internal_error'].includes(code)) uncertain.add(action);
      else if (code === 'link_invalid') return [...uncertain].join(',') || null;
      return null;
    },
  };
}

export const zoomLevels = [1,1.5,2,3,4,6,8,12,16,24,32,48,64];

// Text height is in displayed PDF points; density is displayed pixels per point.
export function pageReadable(smallest,density,zoomed,sharp) {
  return sharp && density>=1.25 && (smallest === null ? zoomed || density>=1.5 : smallest*density>=12);
}

// A few small marks do not determine the reading zoom, but a small clause does.
export function readableTextSize(items) {
  const sizes=items.flatMap(item=>{
    if(typeof item.str!=='string'||!Number.isFinite(item.height)||item.height<=0)return [];
    const count=visibleCharacters(item.str);
    return count?[{height:item.height,count}]:[];
  }).sort((a,b)=>a.height-b.height);
  let count=0;
  for(const size of sizes){count+=size.count;if(count>=20)return size.height;}
  return sizes[0]?.height??null;
}


function visibleCharacters(text) {
  return Array.from(text.replace(/[\s\p{Cc}\p{Default_Ignorable_Code_Point}]/gu,'')).length;
}

export function readingText(items,maxDensity,density) {
  const readable=[],tooSmall=[];
  for(const item of items){
    if(typeof item.str!=='string'||!visibleCharacters(item.str))continue;
    const canReadAtMaxZoom=Number.isFinite(item.height)&&item.height*maxDensity>=12;
    if(canReadAtMaxZoom)readable.push(item);
    if(!canReadAtMaxZoom||item.height*density<12)tooSmall.push(item.str);
  }
  return {smallest:readableTextSize(readable),tooSmall:tooSmall.join('\n')};
}

export function recommendedZoom(smallest,fitDensity,current) {
  const index=zoomLevels.findIndex((level,i)=>i>=current&&pageReadable(smallest,fitDensity*level,i>0,true));
  return index<0?zoomLevels.length-1:index;
}

export function pageRenderBudget(limit=12) {
  let pages=0;
  return {record(){pages++;},reset(){pages=0;},get exhausted(){return pages>=limit;}};
}
