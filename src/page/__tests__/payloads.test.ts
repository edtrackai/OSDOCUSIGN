import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeclineSchema, SavePlacementSchema, SIGNER_CONSENT_VERSION, SubmitSignatureSchema } from '../../contract/index.js';
import type { LinkRouteName } from '../../contract/index.js';
import { signing } from '../client/sign.js';
import { placement } from '../client/place.js';
import { readTab, scopedKey, writeTab } from '../client/session.js';

const ui = vi.hoisted(() => {
  const controls = new Map<string, Node>();
  const buttons = new Map<string, Node>();
  const elements: Node[] = [];
  const imagePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=';
  class Node {
    value = '';
    get valueAsNumber(){return String(this.value).trim()===''?NaN:Number(this.value);}
    checked = false;
    disabled = false;
    inert = false;
    type = '';
    textContent = '';
    parentElement = { hidden: false };
    attributes = new Map<string, string>();
    events = new Map<string, (event: unknown) => unknown>();
    constructor(readonly tag: string, text?: string) {
      this.textContent = text ?? '';
      elements.push(this);
    }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    addEventListener(name: string, action: (event: unknown) => unknown) { this.events.set(name, action); }
    async fire(name: string, event?: unknown) { return this.events.get(name)?.(event); }
    append() {}
    replaceChildren() {}
    focus() {}
    classList={toggle(){}};
    remove() {}
    pixels?:Uint8ClampedArray;
    getContext() {
      const data=this.pixels=new Uint8ClampedArray(600*180*4);
      let start=[0,0];
      return { beginPath() {}, moveTo(x:number,y:number) {start=[x,y];}, lineTo(x:number,y:number) {
        const steps=Math.ceil(Math.hypot(x-start[0]!,y-start[1]!));
        for(let i=0;i<=steps;i++){
          const px=Math.round(start[0]!+(x-start[0]!)*i/Math.max(steps,1));
          const py=Math.round(start[1]!+(y-start[1]!)*i/Math.max(steps,1));
          for(let dy=0;dy<3;dy++)data.set([70,110,220,255],((py+dy)*600+px)*4);
        }
        start=[x,y];
      }, stroke() {}, clearRect() {data.fill(0);},
        getImageData(x=0,y=0,width=600,height=180){
          const result=new Uint8ClampedArray(width*height*4);
          for(let row=0;row<height;row++)result.set(data.subarray(((y+row)*600+x)*4,((y+row)*600+x+width)*4),row*width*4);
          return {data:result,width,height};
        },putImageData(image:{data:Uint8ClampedArray;width:number;height:number},x:number,y:number){
          for(let row=0;row<image.height;row++)data.set(image.data.subarray(row*image.width*4,(row+1)*image.width*4),((y+row)*600+x)*4);
        } };
    }
    rect = { left: 0, top: 0, width: 600, height: 180 };
    getBoundingClientRect() { return this.rect; }
    setPointerCapture() {}
    hasPointerCapture() { return true; }
    releasePointerCapture() {}
    toDataURL() { return imagePng; }
  }
  const content = new Node('main');
  return { Node, controls, buttons, elements, imagePng, content, screen: vi.fn(), redraw:()=>{}, surface: new Node('div'), windowEvents:new Map<string,()=>void>() };
});

// The list of languages and the texts that it gets are tried in a real browser.
vi.mock('../client/language.js', () => ({ showLanguages() {} }));
vi.mock('../client/words.js', async original => ({ ...await original<object>(), learn: async () => {}, speak: async () => {} }));
vi.mock('../client/dom.js', () => ({
  content: ui.content,
  element: (tag: string, text?: string) => new ui.Node(tag, text),
  asWritten: (node: unknown) => node,
  control: (_parent: unknown, label: string | { textContent: string }, tag = 'input') => {
    const node = new ui.Node(tag);
    ui.controls.set(typeof label === 'string' ? label : label.textContent, node);
    return node;
  },
  goTo: (node: { focus(): void }) => node.focus(),
  button: (text: string, _parent: unknown, action: (event: unknown) => unknown) => {
    const node = new ui.Node('button', text);
    node.addEventListener('click', action);
    ui.buttons.set(text, node);
    return node;
  },
  screen: ui.screen,
}));

vi.mock('../client/document.js', () => ({
  verifiedDocument: async () => ({ numPages: 1, incomplete: false, destroy: async () => {} }),
  viewer: (_parent: unknown, _pdf: unknown, _pages: unknown, _boxes: unknown, onPage: (page: number, missing: number, rendered: boolean) => void) => {
    ui.redraw=()=>onPage(1,0,true);
    return {
    page: ui.surface=new ui.Node('div'), frame: new ui.Node('div'), current: 1, select() {}, overlay(){}, dispose(){}, visible(){return {x:0,y:0,width:400,height:300};},
    async show() { ui.redraw(); return true; },
    };
  },
}));

const hash = 'a'.repeat(64);
const pages = [{ widthPt: 400, heightPt: 300 }];
const view = {
  title: 'Agreement', senderName: 'Sender', message: null, fields: [], pages,
  signerName: 'Signer', documentSha256: hash, otherFields: [],
  consent: { version: SIGNER_CONSENT_VERSION, text: 'Please agree.' },
  expiresAt: '2030-01-01T00:00:00Z', addsSignaturePage:true, printedDate:new Date().toISOString().slice(0,10)+' UTC',signers:[],nameDifferenceStatement:'Exact supplied confirmation for Signer.',
};
const activeOutcome={title:view.title,senderName:view.senderName,signerName:view.signerName,signerStatus:'viewed',requestStatus:'in_progress',signedAt:null,declinedAt:null,endedAt:null,completionFailed:false};
const request = {
  title: 'Agreement', signers: [{ id: 'one', key: 'first', name: 'Signer',order:1 }],
  revision:3,placement: { mode: 'signature_page' },pages,expiresAt:'2030-01-01T00:00:00Z',
};

function fakeLink(refuseDrawn = false, placementView: unknown = request) {
  const sent: { name: LinkRouteName; body: unknown }[] = [];
  const call = async (name: LinkRouteName, body?: unknown) => {
    if(name==='signingOutcome'){const signed=sent.some(s=>s.name==='submitSignature')&&!refuseDrawn,declined=sent.some(s=>s.name==='decline');return {...activeOutcome,...(signed?{signerStatus:'signed',signedAt:'2026-01-01T00:00:00Z'}:declined?{signerStatus:'declined',requestStatus:'declined',declinedAt:'2026-01-01T00:00:00Z'}:{})};}
    if (name === 'openSigning') return view;
    if (name === 'openPlacement') return placementView;
    if (name === 'readSigningDocument' || name === 'readPlacementDocument') return new ArrayBuffer(0);
    sent.push({ name, body: JSON.parse(JSON.stringify(body)) });
    if (refuseDrawn && name === 'submitSignature') throw { code: 'invalid_request' };
    return name === 'savePlacement' ? request : null;
  };
  return { call, sent };
}

const control = (label: string) => ui.controls.get(label)!;
const click = (label: string) => {
  const node = ui.buttons.get(label)!;
  expect(node.disabled).toBe(false);
  return node.fire('click');
};
async function consent() {
  const checkbox = ui.elements.filter(node => node.type === 'checkbox').at(-1)!;
  checkbox.checked = true;
  await checkbox.fire('change');
}

function resetUI(){
  ui.controls.clear();
  ui.buttons.clear();
  ui.elements.length = 0;
  ui.screen.mockClear();
}
beforeEach(() => {
  resetUI();
  const storage=new Map<string,string>();
  vi.stubGlobal('sessionStorage',{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value),removeItem:(key:string)=>storage.delete(key)});
  vi.stubGlobal('ImageData',class {constructor(readonly data:Uint8ClampedArray,readonly width:number,readonly height:number){}});
  vi.stubGlobal('document', { documentElement: { classList: { add() {}, remove() {} } }, createTextNode: (text: string) => text,addEventListener(){},removeEventListener(){} });
  ui.windowEvents.clear();
  vi.stubGlobal('window',{addEventListener:(name:string,fn:()=>void)=>ui.windowEvents.set(name,fn),removeEventListener:(name:string)=>ui.windowEvents.delete(name)});
  vi.stubGlobal('location',{pathname:'/sign/test'});
});
afterEach(() => vi.unstubAllGlobals());

it('parses the body the placement Save boxes action sends', async () => {
  const { call, sent } = fakeLink();
  await placement(call);
  control('Signer').value = 'first';
  control('Box type').value = 'signature';
  await click('Add box to this page');
  await click('Save boxes');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.name).toBe('savePlacement');
  expect(SavePlacementSchema.parse(sent[0]!.body)).toEqual({
    revision:3,
    placement: { mode: 'fields', fields: [
      { signer: 'first', type: 'signature', page: 1, x: 12, y: 12, width: 120, height: 36 },
    ] },
  });
  expect(ui.screen).toHaveBeenLastCalledWith('Boxes saved', expect.any(String));
});

const coordinateEdits=[['Left','x',54],['Top','y',63],['Width','width',150],['Height','height',48]] as const;
it.each(coordinateEdits)('keeps an unconfirmed %s through a redraw and confirms it',async(label,key,value)=>{
  const {call,sent}=fakeLink();await placement(call);
  control('Signer').value='first';control('Box type').value='signature';await click('Add box to this page');
  const input=control(label+' (points)');input.value=String(value);await input.fire('input');
  ui.redraw();expect(Number(input.value)).toBe(value);
  await input.fire('change');await click('Save boxes');
  const saved=SavePlacementSchema.parse(sent[0]!.body).placement;
  expect(saved.mode==='fields'&&saved.fields[0]![key]).toBe(value);
});
it.each(coordinateEdits)('saves the visible %s without waiting for a change event',async(label,key,value)=>{
  const {call,sent}=fakeLink();await placement(call);
  control('Signer').value='first';control('Box type').value='signature';await click('Add box to this page');
  const input=control(label+' (points)');input.value=String(value);await input.fire('input');
  ui.redraw();const preventDefault=vi.fn();await ui.buttons.get('Save boxes')!.fire('pointerdown',{button:0,preventDefault});expect(preventDefault).toHaveBeenCalledOnce();
  await click('Save boxes');
  const saved=SavePlacementSchema.parse(sent[0]!.body).placement;
  expect(saved.mode==='fields'&&saved.fields[0]![key]).toBe(value);
});

it('confirms pending numbers when switching boxes and restores a refused number',async()=>{
  const {call,sent}=fakeLink();await placement(call);
  control('Signer').value='first';control('Box type').value='signature';await click('Add box to this page');
  const left=control('Left (points)');left.value='54';await left.fire('input');await left.fire('change');
  await click('Add box to this page');
  left.value='199';await left.fire('input');ui.redraw();
  control('Choose a box to edit').value='0';await control('Choose a box to edit').fire('change');
  expect(Number(left.value)).toBe(54);
  left.value='';await left.fire('input');ui.redraw();await left.fire('change');expect(Number(left.value)).toBe(54);
  control('Choose a box to edit').value='1';await control('Choose a box to edit').fire('change');expect(Number(left.value)).toBe(199);
  await click('Save boxes');const saved=SavePlacementSchema.parse(sent[0]!.body).placement;
  expect(saved.mode==='fields'&&saved.fields.map(box=>box.x)).toEqual([54,199]);
});

it.each([0,1])('confirms the selected box width before dragging box %s',async(index)=>{
  const {call,sent}=fakeLink();await placement(call);
  control('Signer').value='first';control('Box type').value='signature';await click('Add box to this page');
  if(index===1){await click('Add box to this page');control('Choose a box to edit').value='0';await control('Choose a box to edit').fire('change');}
  const width=control('Width (points)');width.value='100';await width.fire('input');
  const target={closest:(selector:string)=>selector==='[data-box]'?{dataset:{box:String(index)}}:null};
  await ui.surface.fire('pointerdown',{button:0,pointerId:1,target,clientX:15,clientY:15});
  await ui.surface.fire('pointermove',{pointerId:1,clientX:30,clientY:15});await ui.surface.fire('pointerup',{pointerId:1});
  await click('Save boxes');const saved=SavePlacementSchema.parse(sent[0]!.body).placement;
  expect(saved.mode==='fields'&&saved.fields[0]!.width).toBe(100);
  if(index===0)expect(saved.mode==='fields'&&saved.fields[0]!.x).toBe(22);
});
it('confirms an edited position before adding another box',async()=>{
  const {call,sent}=fakeLink();await placement(call);
  control('Signer').value='first';control('Box type').value='signature';await click('Add box to this page');
  const left=control('Left (points)');left.value='54';await left.fire('input');await click('Add box to this page');
  await click('Save boxes');const saved=SavePlacementSchema.parse(sent[0]!.body).placement;
  expect(saved.mode==='fields'&&saved.fields[0]!.x).toBe(54);
});
it.each([['72',72],['',12]] as const)('restores the valid pending position on pagehide (%s)',async(typed,expected)=>{
  const {call,sent}=fakeLink();await placement(call);
  control('Signer').value='first';control('Box type').value='signature';await click('Add box to this page');
  const left=control('Left (points)');left.value=typed;await left.fire('input');ui.windowEvents.get('pagehide')!();
  resetUI();await placement(call);control('Choose a box to edit').value='0';await control('Choose a box to edit').fire('change');
  expect(Number(control('Left (points)').value)).toBe(expected);await click('Save boxes');
  const saved=SavePlacementSchema.parse(sent[0]!.body).placement;expect(saved.mode==='fields'&&saved.fields[0]!.x).toBe(expected);
});

it('does not send a box while a pending number is invalid',async()=>{
  const {call,sent}=fakeLink();await placement(call);
  control('Signer').value='first';control('Box type').value='signature';await click('Add box to this page');
  const height=control('Height (points)');height.value='';await height.fire('input');
  await click('Save boxes');expect(sent).toHaveLength(0);expect(Number(height.value)).toBe(36);
  expect(ui.elements.some(node=>node.textContent.includes('Enter a valid number'))).toBe(true);
});

it('parses the body the typed Sign document action sends', async () => {
  const { call, sent } = fakeLink();
  await signing(call);
  control('Signature method').value = 'typed';
  await control('Signature method').fire('change');
  control('Your name').value = '  Signer  ';
  await control('Your name').fire('input');
  await consent();
  await click('Sign document');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.name).toBe('submitSignature');
  expect(SubmitSignatureSchema.parse(sent[0]!.body)).toEqual({
    signature: { method: 'typed', typedName: 'Signer' },
    consent: { version: SIGNER_CONSENT_VERSION, accepted: true },
    documentSha256: hash,printedDate:view.printedDate,
  });
});

it('parses a drawn signature submission and gives specific recovery guidance when refused', async () => {
  const { call, sent } = fakeLink(true);
  await signing(call);
  control('Signature method').value = 'drawn';
  await control('Signature method').fire('change');
  const canvas = ui.elements.find(node => node.tag === 'canvas')!;
  await canvas.fire('pointerdown', { pointerId: 1, clientX: 10, clientY: 10 });
  await canvas.fire('pointermove', { pointerId: 1, clientX: 60, clientY: 30 });
  await consent();
  await click('Sign document');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.name).toBe('submitSignature');
  expect(SubmitSignatureSchema.parse(sent[0]!.body)).toEqual({
    signature: { method: 'drawn', imagePng: ui.imagePng },
    consent: { version: SIGNER_CONSENT_VERSION, accepted: true },
    documentSha256: hash,printedDate:view.printedDate,
  });
  expect(ui.elements.find(node => node.attributes.get('role') === 'alert')!.textContent)
    .toBe('Your drawing could not be accepted. Clear it and draw again, or type your name instead.');
});

it('parses the refusal reason sent by Confirm decline', async () => {
  const { call, sent } = fakeLink();
  await signing(call);
  await click('Decline');
  control('Reason (optional)').value = '  First line\nSecond line  ';
  await click('Confirm decline');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.name).toBe('decline');
  expect(DeclineSchema.parse(sent[0]!.body)).toEqual({ reason: 'First line\nSecond line' });
});

it('requires explicit confirmation of a different typed name', async () => {
  const { call, sent } = fakeLink();
  await signing(call);
  control('Signature method').value='typed';
  await control('Signature method').fire('change');
  control('Your name').value='Different name';
  await control('Your name').fire('input');
  await consent();
  expect(ui.buttons.get('Sign document')!.disabled).toBe(true);
  const difference=ui.elements.filter(node=>node.type==='checkbox')[0]!;
  difference.checked=true;
  await difference.fire('change');
  await click('Sign document');
  expect(SubmitSignatureSchema.parse(sent[0]!.body).signature).toEqual({method:'typed',typedName:'Different name',nameDifferenceAccepted:true});
});

it.each([-3, 3])('allows signing with a clock %s days away from the printed date', async days => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(Date.now() + days * 86400000);
    const {call, sent} = fakeLink();
    await signing(call);
    control('Signature method').value = 'typed';
    control('Your name').value = 'Signer';
    await control('Your name').fire('input');
    await consent();
    await click('Sign document');
    expect(sent).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it('sends the displayed date and asks for a new press when the service changes it',async()=>{
  const sent:unknown[]=[];let changed=false;const next='2030-01-02 UTC';
  const {call}=fakeLink();await signing(async(name,body)=>{if(name==='openSigning')return {...view,printedDate:changed?next:view.printedDate};if(name==='submitSignature'){sent.push(body);if(!changed){changed=true;throw {code:'date_changed'};}return null;}return call(name,body);});
  control('Your name').value='Signer';await control('Your name').fire('input');await consent();await click('Sign document');
  expect(SubmitSignatureSchema.parse(sent[0]).printedDate).toBe(view.printedDate);
  expect(ui.elements.some(n=>n.textContent.includes(view.printedDate)&&n.textContent.includes(next))).toBe(true);
  expect(control('Your name').value).toBe('Signer');expect(sent).toHaveLength(1);
  await click('Sign document');expect(SubmitSignatureSchema.parse(sent[1]).printedDate).toBe(next);
});

it('explains a short drawing immediately and stops an active stroke when the canvas changes size', async () => {
  const {call} = fakeLink();
  await signing(call);
  control('Signature method').value = 'drawn';
  await control('Signature method').fire('change');
  const canvas = ui.elements.find(node => node.tag === 'canvas')!;
  await canvas.fire('pointerdown', {pointerId:1,clientX:10,clientY:10});
  await canvas.fire('pointermove', {pointerId:1,clientX:15,clientY:10});
  expect(ui.elements.some(node=>node.textContent.includes('Draw your signature larger'))).toBe(true);
  canvas.rect = {left:0,top:0,width:300,height:90};
  await canvas.fire('pointermove', {pointerId:1,clientX:120,clientY:10});
  expect(ui.elements.some(node=>node.textContent.includes('The drawing area changed size'))).toBe(true);
  await consent();
  expect(ui.buttons.get('Sign document')!.disabled).toBe(true);
});


it('blocks saving an older draft containing a box below the new dimensions',async()=>{
  const {call,sent}=fakeLink(false,{...request,placement:{mode:'fields',fields:[{id:'field-one',signerId:'one',type:'signature',page:1,x:12,y:12,width:8,height:8}]}});
  await placement(call);
  expect(ui.buttons.get('Save boxes')!.disabled).toBe(true);
  expect(ui.elements.some(node=>node.textContent.includes('is too small'))).toBe(true);
  expect(sent).toHaveLength(0);
});


it('restores typed and drawn entries for the same link, but requires fresh agreement',async()=>{
  const {call}=fakeLink();
  await signing(call);
  control('Your name').value='Signer';await control('Your name').fire('input');
  control('Signature method').value='drawn';await control('Signature method').fire('change');
  const canvas=ui.elements.find(node=>node.tag==='canvas')!;
  await canvas.fire('pointerdown',{pointerId:1,clientX:10,clientY:10});
  await canvas.fire('pointermove',{pointerId:1,clientX:100,clientY:20});
  await canvas.fire('pointerup',{pointerId:1});await consent();
  const originalPixels=canvas.pixels!.slice();
  resetUI();await signing(call);
  expect(ui.elements.find(node=>node.tag==='canvas')!.pixels).toEqual(originalPixels);
  expect(control('Signature method').value).toBe('drawn');
  expect(control('Your name').value).toBe('Signer');
  expect(ui.elements.filter(node=>node.type==='checkbox').at(-1)!.checked).toBe(false);
  expect(ui.buttons.get('Sign document')!.disabled).toBe(true);
  await consent();expect(ui.buttons.get('Sign document')!.disabled).toBe(false);
  await click('Sign document');
  expect(readTab(scopedKey('signature-draft'),null)).toBeNull();
});

it('keeps the typed name on reload and discards it when the link is invalid',async()=>{
  const {call}=fakeLink();await signing(call);
  control('Your name').value='Example signer';await control('Your name').fire('input');
  resetUI();await signing(call);expect(control('Your name').value).toBe('Example signer');
  expect(ui.buttons.get('Sign document')!.disabled).toBe(true);
  await signing(async()=>{throw {code:'link_invalid'};});
  expect(readTab(scopedKey('signature-draft'),null)).toBeNull();
});

it('does not restore the draft after a replacement link and clears it after declining',async()=>{
  const {call}=fakeLink();await signing(call);
  control('Your name').value='Old signer';await control('Your name').fire('input');
  writeTab('scope:/sign/test','replacement');resetUI();await signing(call);
  expect(control('Your name').value).toBe('');
  control('Your name').value='Signer';await control('Your name').fire('input');
  await click('Decline');await click('Confirm decline');
  expect(readTab(scopedKey('signature-draft'),null)).toBeNull();
});

it('clears the draft if the expired link is detected during document delivery',async()=>{
  const {call}=fakeLink();await signing(call);
  control('Your name').value='Signer';await control('Your name').fire('input');
  let gone=false;await signing(async(name,body)=>{if(name==='readSigningDocument'){gone=true;throw {code:'link_invalid'};}if(gone&&name==='signingOutcome')throw {code:'link_invalid'};return call(name,body);});
  expect(readTab(scopedKey('signature-draft'),null)).toBeNull();
});

it('records an outgoing signature before the request and recovers an invalid link after reload',async()=>{
  const {call}=fakeLink();let release!:()=>void;
  const waiting=new Promise<void>(resolve=>{release=resolve;});
  let pendingAtSend:unknown;
  await signing(async(name,body)=>{
    if(name==='submitSignature'){pendingAtSend=readTab(scopedKey('pending-signing-action'),null);await waiting;return null;}
    return call(name,body);
  });
  control('Your name').value='Signer';await control('Your name').fire('input');await consent();const sending=click('Sign document');await Promise.resolve();
  expect(pendingAtSend).toBe('submitSignature');
  resetUI();await signing(async()=>({...activeOutcome,signerStatus:'signed',signedAt:'2026-01-01T00:00:00Z'}));
  expect(ui.screen).toHaveBeenLastCalledWith('Signature recorded',expect.stringContaining('You signed on'));
  expect(readTab(scopedKey('signature-draft'),null)).toBeNull();
  release();await sending;
});

it('only shows the unsigned outcome when an earlier submission is remembered',async()=>{
  const {call}=fakeLink();
  const notice=()=>ui.elements.some(node=>node.textContent==='The service reports that you have not signed yet.');
  await signing(call);expect(notice()).toBe(false);
  control('Your name').value='Signer';await control('Your name').fire('input');
  resetUI();await signing(call);expect(notice()).toBe(false);
  writeTab(scopedKey('uncertain-actions'),['submitSignature']);
  resetUI();await signing(call);expect(notice()).toBe(true);
});

it('shows uncertainty on a still-valid link and requires consent again after reload',async()=>{
  const {call}=fakeLink();writeTab(scopedKey('pending-signing-action'),'submitSignature');
  await signing(call);
  expect(ui.elements.some(node=>node.textContent==='The service reports that you have not signed yet.')).toBe(true);
  expect(ui.buttons.get('Sign document')!.disabled).toBe(true);
  expect(ui.elements.filter(node=>node.type==='checkbox').at(-1)!.checked).toBe(false);
});

it('preserves the distinction between an explicitly refused first submission and an uncertain earlier one',async()=>{
  const {call}=fakeLink();await signing(async(name,body)=>{if(name==='submitSignature')throw {code:'link_invalid'};return call(name,body);});
  control('Your name').value='Signer';await control('Your name').fire('input');await consent();await click('Sign document');
  expect(ui.elements.some(n=>n.textContent.includes('not signed yet'))).toBe(true);
  expect(readTab(scopedKey('pending-signing-action'),null)).toBeNull();
});

it('recognises a confirmed signature even if the link itself subsequently expires',async()=>{
  const {call}=fakeLink();await signing(call);
  control('Your name').value='Signer';await control('Your name').fire('input');await consent();await click('Sign document');
  resetUI();const current=vi.fn(async()=>({...activeOutcome,signerStatus:'signed',signedAt:'2026-01-01T00:00:00Z',requestStatus:'voided'}));await signing(current);
  expect(current).toHaveBeenCalledWith('signingOutcome');expect(ui.screen).toHaveBeenLastCalledWith('Request cancelled',expect.stringContaining('You signed on'));
});


it('shows the current completion state on reload and when another tab opens the link',async()=>{
  let completionFailed=false;
  const current=vi.fn(async()=>({...activeOutcome,requestStatus:'completing',signerStatus:'signed',signedAt:'2026-01-01T00:00:00Z',completionFailed}));
  await signing(current);expect(ui.screen).toHaveBeenLastCalledWith('Signature recorded',expect.stringContaining('The files are being prepared.'));
  completionFailed=true;
  resetUI();await signing(current);expect(ui.screen).toHaveBeenLastCalledWith('Signature recorded',expect.stringContaining('You do not need to sign again'));
  writeTab(scopedKey('signing-result'),null);resetUI();await signing(current);expect(ui.screen).toHaveBeenLastCalledWith('Signature recorded',expect.stringContaining('the signed PDF could not be produced yet'));
  completionFailed=false;
  resetUI();await signing(current);expect(ui.screen).toHaveBeenLastCalledWith('Signature recorded',expect.stringContaining('The files are being prepared.'));
  expect(current.mock.calls).toHaveLength(4);
});
it('reconciles a lost signing answer with the recorded completion failure',async()=>{
  const {call}=fakeLink();let accepted=false;
  await signing(async(name,body)=>{
    if(name==='submitSignature'){accepted=true;throw {code:'connection'};}
    if(name==='signingOutcome'&&accepted)return {...activeOutcome,requestStatus:'completing',signerStatus:'signed',signedAt:'2026-01-01T00:00:00Z',completionFailed:true};
    return call(name,body);
  });
  control('Your name').value='Signer';await control('Your name').fire('input');await consent();await click('Sign document');
  expect(ui.screen).toHaveBeenLastCalledWith('Signature recorded',expect.stringContaining('the signed PDF could not be produced yet'));
  expect(readTab(scopedKey('signature-draft'),null)).toBeNull();
});
it('checks the current failure when an unavailable outcome is retried',async()=>{
  let reachable=false;
  const current=async()=>{if(!reachable)throw {code:'connection'};return {...activeOutcome,requestStatus:'completing',signerStatus:'signed',signedAt:'2026-01-01T00:00:00Z',completionFailed:true};};
  writeTab(scopedKey('pending-signing-action'),'submitSignature');await signing(current);
  expect(ui.screen).toHaveBeenLastCalledWith('Checking your outcome',expect.stringContaining('Trying again.'));
  reachable=true;await click('Try again');
  await vi.waitFor(()=>expect(ui.screen).toHaveBeenLastCalledWith('Signature recorded',expect.stringContaining('the signed PDF could not be produced yet')));
});
it('checks the service again after signing and reports an ended failed completion',async()=>{
  const {call}=fakeLink();let accepted=false;
  await signing(async(name,body)=>{
    if(name==='submitSignature'){accepted=true;return null;}
    if(name==='signingOutcome'&&accepted)return {...activeOutcome,requestStatus:'voided',signerStatus:'signed',signedAt:'2026-01-01T00:00:00Z',completionFailed:true,endedAt:'2026-01-02T00:00:00Z'};
    return call(name,body);
  });
  control('Your name').value='Signer';await control('Your name').fire('input');await consent();await click('Sign document');
  expect(ui.screen).toHaveBeenLastCalledWith('Request ended',expect.stringContaining('The signed PDF could not be produced.'));
});

it('keeps a stale placement draft until the sender chooses which version to save',async()=>{
  const sends:unknown[]=[];let revision=3;
  const {call}=fakeLink();
  const saved={...request,revision:4,placement:{mode:'fields',fields:[{id:'field-one',signerId:'one',type:'signature',page:1,x:200,y:40,width:120,height:36}]}};
  await placement(async(name,body)=>{if(name==='openPlacement')return revision===3?request:saved;if(name==='savePlacement'){sends.push(body);if(revision===3){revision=4;throw {code:'placement_changed'};}return saved;}return call(name,body);});
  control('Signer').value='first';control('Box type').value='signature';await click('Add box to this page');await click('Save boxes');
  expect(sends).toHaveLength(1);
  expect(ui.elements.some(n=>n.textContent.includes('Saved boxes'))).toBe(true);
  expect(ui.elements.some(n=>n.textContent.includes('Your unsaved boxes'))).toBe(true);
  await click('Keep mine and save over the new revision');
  expect(SavePlacementSchema.parse(sends[1]).revision).toBe(4);
  expect(SavePlacementSchema.parse(sends[1]).placement).toEqual({mode:'fields',fields:[{signer:'first',type:'signature',page:1,x:12,y:12,width:120,height:36}]});
});

it('shows the notes that belong to a statement in another language right above it, and sends its language back',async()=>{
  const {call}=fakeLink(),sent:unknown[]=[],notes={notTranslated:'Note one',records:'Note two'},agreed={version:'2026-12-31.v1/pl.1',text:'Words in Polish'};
  await signing(async(name,body)=>{if(name==='submitSignature')sent.push(body);const answer=await call(name,body);return name==='openSigning'?{...answer as object,language:'pl',notes,consent:agreed}:answer;});
  const shown=ui.elements.map(n=>n.textContent),first=shown.indexOf('Note one');
  expect(shown.slice(first,first+2)).toEqual(['Note one','Note two']);
  expect(shown.indexOf('Words in Polish')).toBeGreaterThan(first);
  expect(shown.some(text=>text.startsWith('The certificate records'))).toBe(false);
  control('Your name').value=view.signerName;await control('Your name').fire('input');
  await consent();await click('Sign document');
  expect(sent).toMatchObject([{consent:{version:agreed.version,language:'pl',accepted:true}}]);
});

it('sends the language and the version of the words on the page, also when another window has chosen a language since',async()=>{
  const {call}=fakeLink(),sent:{consent:object}[]=[];let opened=0;
  const shown=(code:string)=>({language:code,notes:{notTranslated:'Note '+code,records:'Records '+code},nameDifferenceStatement:'Other name '+code,consent:{version:'2026-12-31.v1/'+code+'.1',text:'Words '+code}});
  await signing(async(name,body)=>{
    if(name==='submitSignature'){sent.push(body as {consent:object});if(sent.length===1)throw {code:'date_changed'};}
    const answer=await call(name,body);return name==='openSigning'?{...answer as object,...shown(opened++?'ro':'pl')}:answer;
  });
  control('Your name').value=view.signerName;await control('Your name').fire('input');
  await consent();await click('Sign document');
  expect(opened).toBe(2);
  const texts=ui.elements.map(n=>n.textContent);
  expect([texts.includes('Words pl'),texts.includes('Other name pl'),texts.some(text=>/ ro$/.test(text))]).toEqual([true,true,false]);
  await consent();await click('Sign document');
  expect(sent.map(each=>each.consent)).toEqual(Array(2).fill({version:'2026-12-31.v1/pl.1',language:'pl',accepted:true}));
});

it('shows the exact name difference statement provided by the service',async()=>{
  const {call}=fakeLink();await signing(call);
  control('Your name').value='Another name';await control('Your name').fire('input');
  expect(ui.elements.some(n=>n.textContent===view.nameDifferenceStatement)).toBe(true);
});

it('opens the drawing method for an unsupported typed name and keeps that name',async()=>{
  const {call}=fakeLink();
  await signing(async(name,body)=>{if(name==='submitSignature')throw {code:'invalid_request',issues:[{path:'signature.typedName',message:'Some words',text:{name:'refused.letters'}}]};return call(name,body);});
  control('Your name').value='姓名';await control('Your name').fire('input');
  await consent();const difference=ui.elements.filter(n=>n.type==='checkbox')[0]!;difference.checked=true;await difference.fire('change');
  await click('Sign document');
  expect(control('Signature method').value).toBe('drawn');
  expect(control('Your name').value).toBe('姓名');
  expect(ui.elements.some(n=>n.textContent.includes('cannot be printed'))).toBe(true);
  // The page says it in its own words, and the words of the service are only for what it does not know.
  expect(ui.elements.some(n=>n.textContent==='Type a name using supported letters without symbols, or draw your signature.')).toBe(true);
  expect(ui.elements.some(n=>n.textContent.includes('Some words'))).toBe(false);
});
