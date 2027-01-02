import { getDocument, PDFWorker } from './pdf/pdf.mjs';
import { asWritten, element, button, control } from './dom.js';
import { percentages, point, sha256 } from './logic.js';
import { navigationState, readingProgress, pageReadable, readingText, recommendedZoom, zoomLevels, pageRenderBudget } from './reading.js';
import { isHarmlessPdfWarning } from './pdf-warnings.js';
import { readTab, writeTab } from './session.js';
import { words } from './words.js';

/** PDF.js takes ownership of its input. Keep the verified bytes for retry and downloads. */
export async function verifiedDocument(bytes, expected) {
  if (expected && await sha256(bytes) !== expected) throw { code: 'hash' };
  const listeners = new Set();
  let incomplete = false, task, port, worker, pdf, failed, captureWarn;
  const invalidate = () => {
    incomplete = true;
    for (const listener of listeners) listener();
  };
  let originalWarn;
  async function destroy() {
    try { if (task) await Promise.race([task.destroy(),failed,new Promise(resolve=>setTimeout(resolve,1000))]); }
    catch { /* A failed worker may already be gone. */ }
    finally {
      worker?.destroy();
      port?.terminate();
      if (console.warn === captureWarn) console.warn = originalWarn;
      task = port = worker = pdf = undefined;
    }
  }
  async function open() {
    incomplete = false;
    port = new Worker(new URL('./pdf-worker-entry.js',import.meta.url), { type: 'module' });
    worker = new PDFWorker({ port });
    port.addEventListener('message', event => {
      if (event.data?.incompleteDocument === true) invalidate();
    });
    failed = new Promise((_, reject) => {
      port.addEventListener('error', () => { invalidate(); reject({ code: 'document_unreadable' }); }, { once: true });
    });
    failed.catch(() => {});
    originalWarn = console.warn;
    captureWarn = (...args) => {
      if (typeof args[0] === 'string' && args[0].startsWith('Warning: ')) {
        if (!isHarmlessPdfWarning(...args)) invalidate();
      } else originalWarn.apply(console,args);
    };
    console.warn = captureWarn;
    let timeout;
    const deadline = new Promise((_,reject)=>{timeout=setTimeout(()=>reject({code:'connection'}),60000);});
    try {
      task = getDocument({
        data: new Uint8Array(bytes.slice(0)), worker, isEvalSupported: false, useWasm: false,
        enableXfa: false, disableFontFace: true, useSystemFonts: false,
        disableWorkerRendering: true, isImageDecoderSupported: false,
        cMapUrl: new URL('./pdf/cmaps/',import.meta.url).href, cMapPacked: true,
        standardFontDataUrl: new URL('./pdf/standard_fonts/',import.meta.url).href, wasmUrl: new URL('./pdf/decoders/',import.meta.url).href, iccUrl: new URL('./pdf/iccs/',import.meta.url).href,
        stopAtErrors: true,
      });
      pdf = await Promise.race([task.promise,failed,deadline]);
      const metadata = await Promise.race([pdf.getMetadata(),failed,deadline]);
      if (metadata.info.IsXFAPresent) invalidate();
    } catch(error) {
      await destroy();
      throw typeof error?.code==='string'?error:{code:'document_unreadable'};
    } finally {clearTimeout(timeout);}
  }
  await open();
  return {
    get numPages() { return pdf.numPages; },
    getPage: number => Promise.race([pdf.getPage(number),failed]),
    render: (source, options) => Promise.race([source.render(options).promise,failed]),
    text: source => Promise.race([source.getTextContent(),failed]),
    get incomplete() { return incomplete; },
    onIncomplete(listener) { listeners.add(listener); if (incomplete) listener(); },
    async cleanup() { await Promise.race([pdf.cleanup(),failed]); },
    async reload() { await destroy(); await open(); },
    destroy,
  };
}

const maxPixels = 4_000_000;
const maxSide = 4096;
function renderScale(width,height,wanted,pixelLimit=maxPixels) {
  return Math.min(wanted,maxSide/Math.max(width,height),Math.sqrt(pixelLimit/(width*height)));
}
function clearCanvas(canvas) {
  if (!canvas) return;
  canvas.remove();
  canvas.width = canvas.height = 0;
}
function transcriptOf(items) {
  let result = '';
  for (const item of items) {
    if (typeof item.str === 'string') result += item.str + (item.hasEOL ? '\n' : '');
  }
  return result.trim();
}

/** What somebody filled in, in page points, so it stands where the service will print it at every zoom. */
function printedLayer(parent,info,items) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  const draw=(tag,attributes)=>{const node=document.createElementNS(svg.namespaceURI,tag);for(const [name,value] of Object.entries(attributes))node.setAttribute(name,String(value));svg.append(node);return node;};
  svg.setAttribute('class','printed');svg.setAttribute('viewBox','0 0 '+info.widthPt+' '+info.heightPt);svg.setAttribute('aria-hidden','true');
  for(const item of items) {
    if(!item.cross){draw('text',{x:item.x,y:item.y,'font-size':item.size,textLength:item.width,lengthAdjust:'spacingAndGlyphs'}).textContent=item.text;continue;}
    const left=item.x+item.width*.2,right=item.x+item.width*.8,top=item.y+item.height*.2,bottom=item.y+item.height*.8;
    draw('path',{d:`M${left} ${top}L${right} ${bottom}M${right} ${top}L${left} ${bottom}`});
  }
  parent.append(svg);
}

/** `printed` gives the texts and ticks that somebody filled in. `tapped` gets the box of the signer that was pressed on the page. */
export function viewer(parent,pdf,pages,boxes,onPage,editable=false,progressKey,printed=()=>[],tapped) {
  const section = element('section',undefined,parent);
  element('h2',words('reading.title'),section);
  let current=1, loading=false, failed=false, selected=null, rendered=false, zoomIndex=0;
  let source, preview, tile, previewScale=0, smallest=null, pending, timer, disposed=false;
  let extractedItems=[],lastTinyText='';
  const budget=pageRenderBudget();
  const progress = readingProgress(pages.length,progressKey ? readTab(progressKey,[]) : []);
  // Read out in full. On the screen it is the line between the arrows, and a note when there is something to do.
  const label = element('p','',section);label.className='heard';
  label.setAttribute('role','status');
  const nav=element('div',undefined,section);nav.className='pager';
  const arrow=(text,name,action)=>{const node=button(text,nav,action);node.setAttribute('aria-label',name);node.hidden=pages.length===1;return node;};
  const prev=arrow('←',words('reading.previous'),()=>navigate('previous',current-1));
  const where=element('span','',nav);where.setAttribute('aria-hidden','true');
  const next=arrow('→',words('reading.next'),()=>navigate('next',current+1));
  const more=button(words('reading.more'),nav,()=>{rare.hidden=!rare.hidden;more.setAttribute('aria-expanded',String(!rare.hidden));});more.className='more';
  // Everything that is needed now and then.
  const rare=element('div',undefined,section);rare.className='rare';rare.hidden=!editable;more.setAttribute('aria-expanded',String(editable));
  const note=element('p','',section);note.className='note';note.setAttribute('aria-hidden','true');
  const offers=element('div',undefined,section);offers.className='actions offers';
  const retry=button(words('reading.retry'),offers,()=>navigate('retry',current));
  const readable=button(words('reading.make_readable'),offers,()=>{if(rendered&&!loading)resize(recommendedZoom(smallest,fitDensity(),zoomIndex));});
  const whole=button(words('reading.whole_page'),offers,()=>resize(0));
  // A button never disappears while it has the focus.
  for(const node of [retry,readable,whole])node.addEventListener('blur',()=>updateNavigation(node));
  const jumps=element('div',undefined,rare);jumps.className='actions';jumps.hidden=pages.length===1;
  const unread=button(words('reading.next_unread'),jumps,()=>{const n=progress.nextUnread(current);if(n!==null)show(n);});
  const jump=control(jumps,words('reading.page_number'),'input','number');
  jump.min='1';jump.max=String(pages.length);jump.step='1';jump.value='1';
  button(words('reading.go_to_page'),jumps,()=>show(Number(jump.value)));
  jump.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();show(Number(jump.value));}});
  const zoom=element('div',undefined,rare);zoom.className='actions';
  const smaller=button(words('reading.zoom_out'),zoom,()=>resize(Math.max(0,zoomIndex-1)));
  const zoomLabel=element('span',words('reading.fit_width'),zoom);zoomLabel.setAttribute('role','status');
  const larger=button(words('reading.zoom_in'),zoom,()=>resize(Math.min(zoomLevels.length-1,zoomIndex+1)));
  const frame=element('div',undefined,section);
  frame.className='page-frame';frame.tabIndex=0;
  frame.setAttribute('role','region');frame.setAttribute('aria-label',words('reading.frame'));
  const page=element('div',undefined,frame);page.className='page';
  const tiny=element('div',undefined,section);tiny.hidden=true;tiny.className='small-text';
  element('h3',words('reading.too_small'),tiny);
  const tinyFull=asWritten(element('p','',tiny));tinyFull.className='transcript';tinyFull.tabIndex=0;
  const text=element('details',undefined,section);
  element('summary',words('reading.page_text'),text);
  element('p',words('reading.page_text_note'),text);
  const transcript=element('p','',text);transcript.className='transcript';
  function persist() { if(progressKey)writeTab(progressKey,progress.snapshot()); }
  // Another viewer may have taken over, with more pages read than this one knows.
  function notify() { if(disposed)return;persist();onPage?.(current,progress.remaining,rendered); }
  function dimensions() {
    const info=pages[current-1];
    page.style.width=zoomLevels[zoomIndex]*100+'%';
    page.style.aspectRatio=info.widthPt+' / '+info.heightPt;
    zoomLabel.textContent=zoomIndex===0?words('reading.fit_width'):words('reading.zoom',{percent:zoomLevels[zoomIndex]*100});
    smaller.setAttribute('aria-disabled',String(zoomIndex===0));
    larger.setAttribute('aria-disabled',String(zoomIndex===zoomLevels.length-1));
  }
  function say(place,hint='') {
    label.textContent=place+hint;
    where.textContent=pages.length===1?words('reading.single_page'):words('reading.page_of',{page:current,pages:pages.length});
    // The button to make the text readable says enough.
    note.textContent=rendered?progress.snapshot().includes(current)?hint:'':place;
  }
  function updateNavigation(left) {
    const state=navigationState(current,pages.length,loading,failed);
    const offer=(node,possible)=>{node.setAttribute('aria-disabled',String(!possible));node.hidden=!possible&&(node===left||document.activeElement!==node);};
    offer(readable,rendered&&!loading&&recommendedZoom(smallest,fitDensity(),zoomIndex)!==zoomIndex);
    offer(whole,zoomIndex>0);offer(retry,state.retry);
    prev.setAttribute('aria-disabled',String(!state.previous));
    next.setAttribute('aria-disabled',String(!state.next));
    unread.setAttribute('aria-disabled',String(!progress.remaining));
    if (document.activeElement!==jump) jump.value=String(current);
  }
  function navigate(action,number) {
    if(navigationState(current,pages.length,loading,failed)[action]) show(number);
  }
  function resize(index) {
    if(index===zoomIndex||disposed)return;
    zoomIndex=index;dimensions();
    if(rendered){updateReadingText();updateNavigation();scheduleTile();}
  }
  function overlay() {
    page.querySelectorAll('.box, .box-handle, .printed').forEach(node=>node.remove());
    if(!rendered)return;
    const items=printed().filter(item=>item.page===current);
    for(const [index,box] of boxes().entries()) {
      if(box.page!==current)continue;
      const node=element('div',undefined,page);
      node.className='box'+(box.other?' other-box':'')+(box===selected?' selected':'')+(editable?' editable':'');
      node.dataset.box=String(index);node.setAttribute('aria-hidden','true');if(tapped&&!box.other)node.classList.add('open');
      // The number would cover what somebody filled in.
      if(!items.some(item=>item.x>=box.x&&item.x<box.x+box.width&&item.y>=box.y&&item.y<=box.y+box.height))element('span',String(index+1),node).className='box-label';
      const rect=percentages(box,pages[current-1]);
      for(const [key,value] of Object.entries(rect))node.style[key]=value+'%';
      if(editable&&box===selected) {
        const move=element('span','↕',page);move.className='box-handle move-handle';move.dataset.box=String(index);move.setAttribute('aria-hidden','true');
        move.style.left=`clamp(0px, calc(${rect.left}% - 24px), calc(100% - 48px))`;
        move.style.top=`clamp(0px, calc(${rect.top}% - 24px), calc(100% - 24px))`;
        const resize=element('span',undefined,page);resize.className='box-handle resize-handle';resize.dataset.box=String(index);resize.setAttribute('aria-hidden','true');
        resize.style.left=`clamp(24px, ${rect.left+rect.width}%, calc(100% - 24px))`;
        resize.style.top=`clamp(0px, calc(${rect.top+rect.height}% - 12px), calc(100% - 24px))`;
      }
    }
    if(items.length)printedLayer(page,pages[current-1],items);
  }
  function failure() {
    progress.invalidate();rendered=false;failed=true;
    say(words('reading.failed'));
    updateNavigation();notify();
  }
  function cssScale() { return page.getBoundingClientRect().width/pages[current-1].widthPt; }
  function fitDensity(){return cssScale()/zoomLevels[zoomIndex];}
  function updateReadingText(density=cssScale()){
    if(!density)return;
    const maxDensity=density/zoomLevels[zoomIndex]*zoomLevels.at(-1);
    const result=readingText(extractedItems,maxDensity,density);
    smallest=result.smallest;
    if(result.tooSmall===lastTinyText)return;
    lastTinyText=result.tooSmall;tiny.hidden=!lastTinyText;
    tinyFull.textContent=lastTinyText;
  }
  function recordRead(sharp) {
    if(!rendered||pdf.incomplete||!sharp)return;
    const density=cssScale();
    updateReadingText(density);
    if (pageReadable(smallest,density,zoomIndex>0,sharp)) progress.record(current,true);
    say(words('reading.place',{page:current,pages:pages.length,count:progress.remaining}),(progress.snapshot().includes(current)?'':' '+words('reading.zoom_first'))+
      (lastTinyText?' '+words('reading.small_text_below'):''));
    updateNavigation();notify();
  }
  // Render the visible part at screen density. The bounded preview underneath
  // retains the whole page, while only one high-resolution tile is kept.
  let tiling=false, tileAgain=false;
  async function renderTile() {
    if(tiling){tileAgain=true;return;}
    if(!rendered||loading||disposed||pdf.incomplete)return;
    tiling=true;
    const pageNumber=current, zoom=zoomIndex, active=source;
    try {
      const density=cssScale(),dpr=window.devicePixelRatio||1;
      if(previewScale>=density*dpr) {
        clearCanvas(tile);tile=undefined;recordRead(true);return;
      }
      const area=page.getBoundingClientRect(), clip=frame.getBoundingClientRect();
      const x=Math.max(0,clip.left-area.left),y=Math.max(0,clip.top-area.top);
      const layoutZoom=area.width/page.clientWidth;
      const width=Math.min(area.width-x,frame.clientWidth*layoutZoom),height=Math.min(area.height-y,frame.clientHeight*layoutZoom);
      if(width<=0||height<=0)return;
      const ratio=renderScale(width,height,dpr,frame.clientWidth<=500?1_200_000:maxPixels);
      const canvas=document.createElement('canvas');
      canvas.className='page-tile';canvas.width=Math.ceil(width*ratio);canvas.height=Math.ceil(height*ratio);
      canvas.setAttribute('aria-hidden','true');
      Object.assign(canvas.style,{left:x/layoutZoom+'px',top:y/layoutZoom+'px',width:width/layoutZoom+'px',height:height/layoutZoom+'px'});
      try {
        await pdf.render(active,{canvas,viewport:active.getViewport({scale:density}),transform:[ratio,0,0,ratio,-x*ratio,-y*ratio],annotationMode:1});
        if(disposed||current!==pageNumber||zoomIndex!==zoom||pdf.incomplete||!rendered){clearCanvas(canvas);return;}
        clearCanvas(tile);tile=canvas;page.append(canvas);overlay();recordRead(ratio>=1);
      } catch(error) {clearCanvas(canvas);throw error;}
      finally {active.cleanup();}
    } catch {failure();}
    finally {
      tiling=false;
      if(pending)drain();
      else if(tileAgain){tileAgain=false;scheduleTile();}
    }
  }
  function scheduleTile() { clearTimeout(timer);timer=setTimeout(renderTile,100); }
  // For fingers and mice only: everything in a box can be reached in the form as well.
  if(tapped)page.addEventListener('click',event=>{
    if(!rendered)return;
    const at=point(event.clientX,event.clientY,page.getBoundingClientRect(),pages[current-1]),near=10/cssScale();
    const hit=room=>boxes().find(box=>!box.other&&box.page===current&&at.x>=box.x-room&&at.x<=box.x+box.width+room&&at.y>=box.y-room&&at.y<=box.y+box.height+room);
    const box=hit(0)??hit(near);if(box)tapped(box);
  });
  frame.addEventListener('scroll',scheduleTile);
  const observer=new ResizeObserver(()=>{if(rendered){updateReadingText();updateNavigation();scheduleTile();}});observer.observe(frame);
  async function draw(number) {
    // A new page starts at its beginning, and not where the last one was left.
    if(number!==current)frame.scrollTo(0,0);
    current=number;loading=true;rendered=false;clearTimeout(timer);
    say(words('reading.loading_page',{page:number}));updateNavigation();notify();
    clearCanvas(tile);clearCanvas(preview);tile=preview=undefined;
    source?.cleanup();source=undefined;page.replaceChildren();transcript.textContent='';
    extractedItems=[];smallest=null;lastTinyText='';tiny.hidden=true;tinyFull.textContent='';dimensions();
    try {
      if(pdf.incomplete||failed){await pdf.reload();progress.reset();budget.reset();}
      else if(budget.exhausted){await pdf.cleanup();budget.reset();}
      source=await pdf.getPage(number);
      const info=pages[number-1];
      previewScale=renderScale(info.widthPt,info.heightPt,Math.min(3,Math.max(1,fitDensity()*(window.devicePixelRatio||1))),600_000);
      const viewport=source.getViewport({scale:previewScale});
      preview=document.createElement('canvas');
      preview.className='page-preview';preview.width=Math.ceil(viewport.width);preview.height=Math.ceil(viewport.height);
      preview.setAttribute('role','img');preview.setAttribute('aria-label',words('reading.picture',{page:number}));
      await pdf.render(source,{canvas:preview,viewport,annotationMode:1});
      const extracted=await pdf.text(source);
      if(pdf.incomplete)throw new Error('Incomplete document');
      page.append(preview);
      extractedItems=extracted.items;updateReadingText();budget.record();
      const inFile=transcriptOf(extracted.items);
      transcript.textContent=inFile||words('reading.no_text');
      if(inFile)asWritten(transcript);else for(const name of ['lang','dir'])transcript.removeAttribute(name);
      rendered=true;failed=false;overlay();
      recordRead(previewScale>=cssScale());
    } catch {clearCanvas(preview);preview=undefined;failure();}
    finally {source?.cleanup();loading=false;updateNavigation();notify();}
    if(rendered)scheduleTile();
  }
  function drain() {
    if(loading||tiling||disposed||!pending)return;
    const request=pending;pending=undefined;
    draw(request.number).finally(()=>{request.resolve(rendered&&current===request.number);drain();});
  }
  function show(number) {
    if(!Number.isInteger(number)||number<1||number>pages.length||disposed)return Promise.resolve(false);
    return new Promise(resolve=>{
      if(pending)pending.resolve(false);
      pending={number,resolve};drain();
    });
  }
  queueMicrotask(()=>pdf.onIncomplete(()=>{if(!disposed)failure();}));
  dimensions();updateNavigation();
  const select=box=>{selected=box;overlay();};
  return {show,page,frame,overlay,select,more:rare,
    /** Opens the page of a box and moves it into view, also when the page is enlarged. */
    async reveal(box) {
      // The screen moves at once. By the time another page has loaded, somebody may be typing further down.
      frame.scrollIntoView({block:'nearest'});
      if((current!==box.page||!rendered)&&!await show(box.page))return false;
      select(box);
      const scale=cssScale();
      frame.scrollTo((box.x+box.width/2)*scale-frame.clientWidth/2,(box.y+box.height/2)*scale-frame.clientHeight/2);
      return true;
    },
    /** The next thing to do for reading: enlarge this page, or open the next one. */
    readNext() {
      const unread=progress.nextUnread(current-1);
      if(unread===current&&rendered)resize(recommendedZoom(smallest,fitDensity(),zoomIndex));
      else if(unread!==null)void show(unread);
      section.scrollIntoView({block:'start'});
    },get current(){return current;},
    visible() {
      const area=page.getBoundingClientRect(),clip=frame.getBoundingClientRect(),info=pages[current-1],scale=cssScale();
      const x=Math.max(0,clip.left-area.left)/scale,y=Math.max(0,clip.top-area.top)/scale;
      const layoutZoom=area.width/page.clientWidth;
      return {x,y,width:Math.min(info.widthPt-x,frame.clientWidth*layoutZoom/scale),height:Math.min(info.heightPt-y,frame.clientHeight*layoutZoom/scale)};
    },
    dispose(){disposed=true;observer.disconnect();clearTimeout(timer);clearCanvas(tile);clearCanvas(preview);source?.cleanup();},
  };
}
