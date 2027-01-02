import { asWritten, element, button, control, content, goTo, screen } from './dom.js';
import { verifiedDocument, viewer } from './document.js';
import { errorMessage, singleAction, sameName, printableTime, saveBytes, drawingMeetsLimits } from './logic.js';
import { signingRequirements, mutationOutcome } from './reading.js';
import { readingKey, scopedKey, readTab, writeTab } from './session.js';
import { outcomePresentation } from './outcome-view.js';
import { formIssues,signingIssueLabel } from './form-issues.js';
import { inputForm, pagesOf } from './sign-inputs.js';
import { nextBar } from './next-bar.js';
import { showLanguages } from './language.js';
import { learn, speak, words } from './words.js';

/** What a box is for. For what signers fill in, that is the question in quotation marks. */
const typeOf=box=>['signature','name','date','initials'].includes(box.type)?words('box.'+box.type):box.type;

export async function signing(call) {
  const terminalKey=scopedKey('signing-result'),uncertainKey=scopedKey('uncertain-actions'),pendingKey=scopedKey('pending-signing-action'),draftKey=scopedKey('signature-draft');
  const restored=readTab(uncertainKey,[]);
  let outcome=mutationOutcome(Array.isArray(restored)?restored:[]);
  const pending=readTab(pendingKey);
  if(pending==='submitSignature'||pending==='decline'){
    outcome.failure(pending,'connection');
    writeTab(uncertainKey,outcome.snapshot());writeTab(pendingKey,null);
  }
  const hadAttempt=Boolean(readTab(terminalKey)||outcome.snapshot().length);
  function clearOutcome(){outcome=mutationOutcome();writeTab(terminalKey,null);writeTab(pendingKey,null);writeTab(uncertainKey,null);}
  /** `more` adds what else belongs on the page. */
  function showCurrent(result,more=()=>{}){
    const presentation=outcomePresentation(result);
    clearOutcome();
    if(!presentation)return false;
    writeTab(draftKey,null);writeTab(terminalKey,result.signerStatus==='signed'?'submitSignature':result.signerStatus==='declined'?'decline':null);
    screen(presentation.title,presentation.message);more();
    // Only for this window. Emails use the language of the signature.
    showLanguages(async code=>{await speak(code);showCurrent(result,more);return '';});return true;
  }
  function unavailableOutcome(error){
    showLanguages();
    const remembered=readTab(terminalKey),uncertain=outcome.snapshot().length>0;
    if(error.code==='link_invalid'){
      writeTab(draftKey,null);
      if(remembered||uncertain){screen(words('outcome.unavailable'),words('outcome.not_found'));return;}
      screen(words('page.unavailable'),errorMessage(error.code));return;
    }
    const note=remembered==='submitSignature'?words('outcome.tab_signed')+' ':remembered==='decline'?words('outcome.tab_declined')+' ':uncertain?words('outcome.tab_sent')+' ':'';
    screen(words('outcome.checking'),note+words('outcome.no_connection'));
    let timer,checking=false;
    const retry=()=>{if(checking)return;checking=true;clearTimeout(timer);void signing(call).catch(error=>unavailableOutcome(error));};
    button(words('page.try_again'),content,retry);timer=setTimeout(retry,4000);
  }
  let view,bytes;
  try{
    const result=await call('signingOutcome');await speak(result.language);
    if(showCurrent(result))return;
  }catch(error){unavailableOutcome(error);return;}
  try{view=await call('openSigning');await speak(view.language);bytes=await call('readSigningDocument');}
  catch(error){
    if(error.code==='link_invalid'){
      try{if(showCurrent(await call('signingOutcome')))return;showLanguages();screen(words('outcome.not_signed'),words('outcome.open_again'));button(words('page.try_again'),content,()=>void signing(call));return;}catch(outcomeError){unavailableOutcome(outcomeError);return;}
    }
    throw error;
  }
  const pdf = await verifiedDocument(bytes,view.documentSha256);
  if (pdf.numPages !== view.pages.length) {
    await pdf.destroy();
    throw {code:'hash'};
  }
  const storedDraft=readTab(draftKey);
  const keptDraft=storedDraft?.hash===view.documentSha256?storedDraft:null;
  if(storedDraft&&!keptDraft)writeTab(draftKey,null);
  await writePage(view,keptDraft,1);

  /** The page with the document and everything that the signer does. It is written again when they choose another language. */
  function writePage(view,draft,firstPage){
    screen(view.title,words('signing.sender',{name:view.senderName}),true);
    if(hadAttempt)element('p',words('outcome.not_signed_yet'),content).setAttribute('role','status');
    if(view.message)asWritten(element('p',view.message,content)).className='sender-message';
    element('p',words('signing.sign_by',{time:printableTime(view.expiresAt)}),content);
    function copy(parent) {
      button(words('signing.save_copy'),parent,()=>saveBytes(bytes,'unsigned-document.pdf'));
    }
    // The document, and beside it on a wide screen everything that the signer does.
    document.documentElement.classList.add('signing-page');
    const both=element('div',undefined,content);both.className='signing';
    const reading=element('div',undefined,both),steps=element('div',undefined,both);reading.className='reading';steps.className='steps';
    const bar=nextBar(content);
    let remaining=view.pages.length,pageReady=false;
    const filling=inputForm(view,call,draft,edited=>{
      // The signature stands for the answers, so after a change the signer agrees again.
      if(edited){consent.checked=false;saveDraft();}
      documentView.overlay();update();
    });
    const ownFields=[...view.fields,...filling.boxes],otherFields=[...view.otherFields,...filling.otherBoxes];
    const displayFields=[...ownFields,...otherFields.map(field=>({...field,other:true}))];
    const documentView=viewer(reading,pdf,view.pages,()=>displayFields,(_,missing,rendered)=>{remaining=missing;pageReady=rendered;update();},false,readingKey(view.documentSha256),filling.printed,box=>{if(!filling.open(box))toSignature();});
    copy(documentView.more);
    if(ownFields.length){
      const actions=element('div',undefined,documentView.more);actions.className='actions';
      let index=-1;
      button(words('signing.next_box'),actions,async()=>{
        index=(index+1)%ownFields.length;const field=ownFields[index];
        if(await documentView.reveal(field)){
          fieldLabel.textContent=words('signing.box_place',{number:index+1,count:ownFields.length,type:typeOf(field),page:field.page});
        }
      });
      const fieldLabel=element('span','',actions);fieldLabel.setAttribute('role','status');
    }
    filling.build(steps,documentView,filling.boxes);
    const preview=element('section',undefined,steps);
    element('h2',words('signing.will_be_added'),preview);
    const additions=element('ul',undefined,preview);
    if(view.addsSignaturePage)element('li',words('signing.adds_page'),additions);
    const signatureEntries=[],dateEntries=[];
    let boxList=additions;
    if(displayFields.length>3){
      // Everybody can read the single boxes, and nobody has to scroll past them. What somebody filled in stays in sight.
      const all=element('details',undefined,element('li',undefined,additions));element('summary',words('signing.all_boxes',{count:displayFields.length}),all);
      boxList=element('ul',undefined,all);
      // One line for each answer, however many places it stands in.
      const given=otherFields.filter(field=>(field.filledIn||field.type==='initials')&&field.text!==undefined),same=(one,two)=>['signerName','type','text'].every(name=>one[name]===two[name]);
      for(const [index,field] of given.entries())if(given.findIndex(each=>same(each,field))===index)element('li',words('signing.filled_in_by',{name:field.signerName,type:typeOf(field),answer:field.text,...pagesOf(given.filter(each=>same(each,field)))}),additions);
    }
    for(const [i,field] of displayFields.entries()){
      const text=field.text===undefined?'':': '+field.text;
      const description=words(field.other?'box.other':'box.own',{number:i+1,page:field.page,type:typeOf(field),name:field.signerName})+text;
      const item=element('li',description,boxList);
      if(!field.other&&field.type==='signature')signatureEntries.push({item,description});
      if(!field.other&&field.type==='date')dateEntries.push({item,index:i,description:words('box.own',{number:i+1,page:field.page,type:typeOf(field)})});
    }
    if(filling.boxes.length)element('li',words('signing.you_fill_in'),additions);
    if(view.otherInputs?.some(input=>input.answer===undefined))element('li',words('signing.others_fill_in'),additions);
    const dateLine=element('li',words('signing.printed_date',{date:view.printedDate}),additions);
    element('li',words('signing.codes'),additions);
    const signers=element('details',undefined,preview);
    element('summary',words('signing.signers',{signed:view.signers.filter(person=>person.status==='signed').length,count:view.signers.length}),signers);
    const people=element('ul',undefined,signers);
    for(const person of view.signers){
      const signed=person.status==='signed'&&person.signedAt&&(person.signature?'signed_'+person.signature.method:'signed_at');
      element('li',person.order+'. '+person.name+': '+words('people.'+(signed||person.status),{signature:person.signature?.typedName??'',time:person.signedAt?printableTime(person.signedAt):''}),people);
    }
    const form=element('section',undefined,steps);
    element('h2',words('signing.your_signature'),form);
    const method=control(form,words('signing.method'),'select');
    for(const [value,label] of [['typed',words('signing.type_name')],['drawn',words('signing.draw')]]){
      const option=element('option',label,method);option.value=value;
    }
    const typedPanel=element('div',undefined,form);
    const typed=control(typedPanel,words('signing.your_name'));
    element('p',words('signing.name_hint'),typedPanel).className='hint';
    const typedIssue=element('p','',typedPanel);typedIssue.id='typed-issue';typed.setAttribute('aria-describedby',typedIssue.id);
    typed.maxLength=200;typed.autocomplete='name';
    method.value=draft?.method==='drawn'?'drawn':'typed';
    typed.value=typeof draft?.typedName==='string'?draft.typedName.slice(0,200):'';
    const differenceLabel=element('label',undefined,typedPanel);
    differenceLabel.hidden=true;
    const difference=element('input',undefined,differenceLabel);difference.type='checkbox';
    const differenceText=element('span',view.nameDifferenceStatement,differenceLabel);
    const differenceIssue=element('p','',typedPanel);differenceIssue.id='difference-issue';difference.setAttribute('aria-describedby',differenceIssue.id);
    let forceDifference=false;
    const drawing=element('div',undefined,form);drawing.hidden=true;
    element('p',words('signing.draw_hint'),drawing);
    const canvas=element('canvas',undefined,drawing);canvas.id='drawing';canvas.width=600;canvas.height=180;
    canvas.setAttribute('role','img');canvas.setAttribute('aria-label',words('signing.drawing_area'));
    const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.strokeStyle='#466edc';ctx.lineWidth=3;ctx.lineCap='round';
    const imageIssue=element('p','',drawing);imageIssue.id='image-issue';canvas.setAttribute('aria-describedby',imageIssue.id);
    const drawingFeedback=element('p','',drawing);drawingFeedback.setAttribute('role','status');
    let drawn=false,pointer=null,strokeRect,drawingDirty=false,savedDrawing=null;
    function captureDrawing(){
      const {data}=ctx.getImageData(0,0,canvas.width,canvas.height);
      let left=canvas.width,top=canvas.height,right=-1,bottom=-1;
      for(let i=3;i<data.length;i+=4){
        if(!data[i])continue;
        const index=(i-3)/4,x=index%canvas.width,y=Math.floor(index/canvas.width);
        left=Math.min(left,x);top=Math.min(top,y);right=Math.max(right,x);bottom=Math.max(bottom,y);
      }
      if(right<0)return null;
      const width=right-left+1,height=bottom-top+1;
      const pixels=ctx.getImageData(left,top,width,height).data;
      let binary='';
      for(let i=0;i<pixels.length;i+=16384)binary+=String.fromCharCode(...pixels.subarray(i,i+16384));
      return {left,top,width,height,pixels:btoa(binary)};
    }
    function restoreDrawing(){
      try{
        const saved=draft?.drawing;
        if(!saved)return;
        const {left,top,width,height,pixels}=saved;
        if(![left,top,width,height].every(Number.isInteger)||left<0||top<0||width<=0||height<=0||left+width>canvas.width||top+height>canvas.height||typeof pixels!=='string'||pixels.length!==4*Math.ceil(width*height*4/3))return;
        const data=Uint8ClampedArray.from(atob(pixels),character=>character.charCodeAt(0));
        if(data.length!==width*height*4)return;
        ctx.putImageData(new ImageData(data,width,height),left,top);savedDrawing=saved;
        drawn=drawingMeetsLimits(ctx.getImageData(0,0,canvas.width,canvas.height));
        drawingFeedback.textContent=drawn?'':words('signing.draw_larger');
      }catch{ctx.clearRect(0,0,canvas.width,canvas.height);savedDrawing=null;}
    }
    function saveDraft(){
      if(finished||scopedKey('signature-draft')!==draftKey)return;
      if(drawingDirty){savedDrawing=captureDrawing();drawingDirty=false;}
      const kept={hash:view.documentSha256,method:method.value,typedName:typed.value,drawing:savedDrawing,...filling.given()};
      writeTab(draftKey,kept);return kept;
    }
    function xy(event,rect){return [(event.clientX-rect.left)*canvas.width/rect.width,(event.clientY-rect.top)*canvas.height/rect.height];}
    canvas.addEventListener('pointerdown',event=>{
      if(pointer!==null||busy)return;
      pointer=event.pointerId;canvas.setPointerCapture(pointer);
      strokeRect=canvas.getBoundingClientRect();
      ctx.beginPath();ctx.moveTo(...xy(event,strokeRect));
    });
    canvas.addEventListener('pointermove',event=>{
      if(pointer!==event.pointerId||busy)return;
      const rect=canvas.getBoundingClientRect();
      if(rect.width!==strokeRect.width||rect.height!==strokeRect.height){interruptDrawing();return;}
      const position=xy(event,rect);
      ctx.lineTo(...position);ctx.stroke();drawingDirty=true;imageIssue.textContent='';canvas.setAttribute('aria-invalid','false');
      drawn=drawingMeetsLimits(ctx.getImageData(0,0,canvas.width,canvas.height));
      drawingFeedback.textContent=drawn?'':words('signing.draw_larger');
      update();
    });
    function interruptDrawing(){
      if(pointer===null)return;
      const interrupted=pointer;pointer=null;
      if(canvas.hasPointerCapture(interrupted))canvas.releasePointerCapture(interrupted);
      drawingFeedback.textContent=words('signing.drawing_interrupted');
      saveDraft();
    }
    canvas.addEventListener('pointerup',e=>{if(pointer===e.pointerId){pointer=null;saveDraft();}});
    for(const event of ['pointercancel','lostpointercapture'])canvas.addEventListener(event,e=>{if(pointer===e.pointerId)interruptDrawing();});
    window.addEventListener('resize',interruptDrawing);
    button(words('signing.clear_drawing'),drawing,()=>{if(!busy){ctx.clearRect(0,0,canvas.width,canvas.height);drawn=false;pointer=null;drawingDirty=false;savedDrawing=null;drawingFeedback.textContent='';saveDraft();update();}});
    // Right above the agreement, so that nobody gets there without passing it.
    if(view.notes)element('p',view.notes.notTranslated,form);
    element('p',view.notes?.records??words('signing.certificate_records'),form);
    const consentLabel=element('label',undefined,form);
    const consent=element('input',undefined,consentLabel);consent.type='checkbox';consent.checked=false;
    element('span',view.consent.text,consentLabel);
    const consentIssue=element('p','',form);consentIssue.id='consent-issue';consent.setAttribute('aria-describedby',consentIssue.id);
    const feedback=element('p','',form);feedback.className='transcript';feedback.setAttribute('role','alert');feedback.tabIndex=-1;
    const requirements=element('p','',form);requirements.id='sign-requirements';requirements.setAttribute('role','status');
    const actions=element('div',undefined,form);actions.className='actions';
    const run=singleAction();
    let busy=false,finished=false,datePending=false;
    const dateRetry=button(words('signing.check_date'),form,()=>run(async()=>{if(busy)return;busy=true;update();try{await refreshDate();}finally{busy=false;if(!finished)update();}}));dateRetry.hidden=true;
    const submit=button(words('signing.sign'),actions,()=>{
      if(busy||finished||submit.disabled)return;
      const signature=method.value==='typed'?{method:'typed',typedName:typed.value.trim(),...(difference.checked&&!differenceLabel.hidden?{nameDifferenceAccepted:true}:{})}:{method:'drawn',imagePng:canvas.toDataURL('image/png')};
      return act('submitSignature',{signature,consent:{version:view.consent.version,...(view.language?{language:view.language}:{}),accepted:true},documentSha256:view.documentSha256,printedDate:view.printedDate,...filling.given(),...(view.earlierAnswersSha256?{earlierAnswersSha256:view.earlierAnswersSha256}:{})},feedback);
    },true);
    submit.setAttribute('aria-describedby',requirements.id);
    const declinePanel=element('section',undefined,steps);declinePanel.hidden=true;
    element('h2',words('signing.decline_title'),declinePanel);
    element('p',words('signing.decline_note'),declinePanel);
    const reason=control(declinePanel,words('signing.reason'),'textarea');reason.maxLength=500;reason.value=draft?.reason??'';declinePanel.hidden=!draft?.declining;
    const declineFeedback=element('p','',declinePanel);declineFeedback.id='decline-issue';declineFeedback.className='transcript';reason.setAttribute('aria-describedby',declineFeedback.id);declineFeedback.setAttribute('role','alert');declineFeedback.tabIndex=-1;
    const decline=button(words('signing.confirm_decline'),declinePanel,()=>{if(!busy&&!finished)act('decline',{reason:reason.value.trim()},declineFeedback);});
    const cancel=button(words('signing.cancel'),declinePanel,()=>{if(!busy){declinePanel.hidden=true;openDecline.focus();}});
    const openDecline=button(words('signing.decline'),actions,()=>{if(!busy){declinePanel.hidden=false;reason.focus();}});
    function toSignature(){goTo(method.value==='typed'?typed:method);}
    const places={read:()=>documentView.readNext(),sign:toSignature,agree:()=>goTo(consent)};
    function update(){
      const differs=method.value==='typed'&&Boolean(typed.value.trim())&&(!sameName(typed.value,view.signerName)||forceDifference);
      differenceLabel.hidden=!differs;
      const signed=method.value==='typed'?Boolean(typed.value.trim()):drawn;
      for(const {item,description} of signatureEntries)item.textContent=description+(method.value==='typed'&&typed.value.trim()?': '+typed.value.trim():method.value==='drawn'&&drawn?': '+words('box.drawn'):'');
      // One list for the button and for the bar, in the order of the page. Each step knows where it is done.
      const missing=signingRequirements(remaining,view.pages.length,signed,consent.checked,busy).map(each=>({...each,go:places[each.step]}));
      const before=(step,...more)=>{const at=missing.findIndex(each=>each.step===step);missing.splice(at<0?missing.length:at,0,...more);};
      if(!busy)before(signed?'agree':'sign',...filling.missing());
      if(!busy&&differs&&!difference.checked)before('agree',{message:words('step.confirm_name'),go:()=>goTo(difference)});
      if(!busy&&!pageReady)missing.push({message:words('step.wait_for_page'),go:()=>documentView.frame.scrollIntoView({block:'nearest'})});
      filling.busy(busy);
      if(datePending)missing.push({message:words('step.check_date'),go:()=>goTo(dateRetry.hidden?submit:dateRetry)});
      const message=missing.length?missing.map(each=>each.message).join('. ')+'.':words('signing.ready_sentence');
      bar.show(missing[0]??{message:words('step.ready'),go:()=>goTo(submit)},!missing.length,busy);
      if(requirements.textContent!==message)requirements.textContent=message;
      // Keep focus on the action while a request is pending.
      submit.disabled=!busy&&missing.length>0;
      submit.setAttribute('aria-disabled',String(busy||finished||submit.disabled));
      for(const control of [decline,cancel,openDecline])control.setAttribute('aria-disabled',String(busy||finished));
    }
    function leaveForm(){
      finished=true;
      window.removeEventListener('pagehide',saveDraft);window.removeEventListener('resize',interruptDrawing);
      documentView.dispose();bar.remove();
    }
    function closeForm(clearDraft){
      if(clearDraft)writeTab(draftKey,null);else saveDraft();
      leaveForm();document.documentElement.classList.remove('signing-page');
      void pdf.destroy();
    }
    /** The same page in another language, with everything that was filled in. Only the agreements are open again, because nobody agreed to these words yet. */
    const changeLanguage=code=>run(async()=>{
      if(busy||finished)return;
      busy=true;update();
      let agreed;
      try{
        await learn(code);agreed=await call('chooseLanguage',{language:code});
      }finally{busy=false;update();}
      const again=consent.checked||difference.checked,kept={...saveDraft(),reason:reason.value,declining:!declinePanel.hidden},at=documentView.current;
      const {consent:_consent,language:_language,notes:_notes,nameDifferenceStatement:_statement,...rest}=view;
      leaveForm();await speak(code);
      void writePage({...rest,...agreed},kept,at);
      return again?words('language.agree_again'):'';
    });
    async function reconcileAction(actionFeedback,confirmed){
      try{
        const result=await call('signingOutcome');
        if(outcomePresentation(result)){closeForm(true);showCurrent(result,()=>copy(content));return;}
        clearOutcome();consent.checked=false;
        actionFeedback.textContent=words('outcome.check_agreement');actionFeedback.focus();
      }catch(error){closeForm(confirmed||error.code==='link_invalid');unavailableOutcome(error);}
    }
    async function refreshDate(){
      const previous=view.printedDate;datePending=true;dateRetry.hidden=true;
      try{
        const latest=await call('openSigning');
        if(latest.documentSha256!==view.documentSha256){feedback.textContent=words('signing.document_changed');feedback.focus();return;}
        // The signer agrees to what stands on this page. Its words, version and language stay together, also when another window chose a language since.
        const {consent:agreed,language,notes,nameDifferenceStatement}=view;
        view={...latest,consent:agreed,language,notes,nameDifferenceStatement};dateLine.textContent=words('signing.printed_date',{date:view.printedDate});
        for(const entry of dateEntries){const field=view.fields.find(f=>f.id===displayFields[entry.index].id);if(field){Object.assign(displayFields[entry.index],field);entry.item.textContent=entry.description+': '+field.text;}}
        documentView.overlay();datePending=false;
        feedback.textContent=words('signing.date_changed',{before:previous,now:view.printedDate});feedback.focus();
      }catch(error){
        if(error.code==='link_invalid'){await reconcileAction(feedback,false);return;}
        feedback.textContent=errorMessage(error.code)+' '+words('signing.check_date_first');dateRetry.hidden=false;feedback.focus();
      }
    }
    function clearIssues(){for(const [node,control] of [[typedIssue,typed],[differenceIssue,difference],[imageIssue,canvas],[consentIssue,consent]]){node.textContent='';control.setAttribute('aria-invalid','false');}}
    function showIssues(error,actionFeedback){
      const issues=formIssues(error);if(!issues.length)return false;
      const targets=[['signature.typedName',typedIssue,typed],['signature.nameDifferenceAccepted',differenceIssue,difference],['signature.imagePng',imageIssue,canvas],['consent',consentIssue,consent]];
      for(const [path,node,control] of targets){const matches=issues.filter(issue=>issue.path.startsWith(path));if(matches.length){node.textContent=matches.map(issue=>issue.message).join('\n');control.setAttribute('aria-invalid','true');}}
      actionFeedback.textContent=issues.map(issue=>[signingIssueLabel(issue.path),issue.message].filter(Boolean).join(': ')).join('\n');actionFeedback.focus();
      // What was filled in stands above the signature, so the signer is taken there.
      filling.busy(false);filling.show(issues);return true;
    }
    function act(name,payload,actionFeedback){
      return run(async()=>{
        busy=true;clearIssues();update();actionFeedback.textContent=words('signing.sending');
        if(name==='submitSignature'){
          try{if(!await filling.confirm()){consent.checked=false;busy=false;update();actionFeedback.textContent=words('signing.nothing_sent_check');actionFeedback.focus();return;}}
          catch(error){busy=false;update();if(error.code==='link_invalid'){await reconcileAction(actionFeedback,false);return;}actionFeedback.textContent=words('signing.nothing_sent')+' '+errorMessage(error.code);actionFeedback.focus();return;}
        }
        writeTab(pendingKey,name);
        try{await call(name,payload);writeTab(terminalKey,name);writeTab(uncertainKey,null);writeTab(pendingKey,null);writeTab(draftKey,null);await reconcileAction(actionFeedback,true);}
        catch(error){
          outcome.failure(name,error.code);
          writeTab(uncertainKey,outcome.snapshot());writeTab(pendingKey,null);
          if(error.code==='date_changed'){await refreshDate();return;}
          if(['link_invalid','connection','unknown','internal_error','unavailable','invalid_state'].includes(error.code)){await reconcileAction(actionFeedback,false);return;}
          if(name==='submitSignature'&&payload.signature.method==='typed'&&formIssues(error).some(issue=>issue.path==='signature.typedName'&&issue.text?.name==='refused.letters')){
            showIssues(error,actionFeedback);method.value='drawn';displayMethod();consent.checked=false;difference.checked=false;saveDraft();
            drawingFeedback.textContent=words('signing.cannot_print_name');method.focus();return;
          }
          if(showIssues(error,actionFeedback))return;
          if(name==='submitSignature'&&payload.signature.method==='typed'&&error.code==='typed_name_differs'){
            forceDifference=true;difference.checked=false;actionFeedback.textContent=words('signing.confirm_name');
          }else if(name==='submitSignature'&&payload.signature.method==='typed'&&error.code==='invalid_request'){
            actionFeedback.textContent=words('signing.name_refused');
          }else if(name==='submitSignature'&&payload.signature.method==='drawn'&&error.code==='invalid_request'){
            actionFeedback.textContent=words('signing.drawing_refused');
          }else actionFeedback.textContent=errorMessage(error.code);
          actionFeedback.focus();
        }finally{busy=false;if(!finished)update();}
      });
    }
    function displayMethod(){drawing.hidden=method.value!=='drawn';typedPanel.hidden=method.value!=='typed';}
    method.addEventListener('change',()=>{displayMethod();saveDraft();update();});
    typed.addEventListener('input',()=>{typedIssue.textContent='';typed.setAttribute('aria-invalid','false');forceDifference=false;difference.checked=false;saveDraft();update();});
    difference.addEventListener('change',update);
    consent.addEventListener('change',()=>{consentIssue.textContent='';consent.setAttribute('aria-invalid','false');update();});
    displayMethod();restoreDrawing();
    window.addEventListener('pagehide',saveDraft);
    // Nobody draws on the bar by mistake, and next to the button it has nothing more to say.
    bar.awayFor(canvas,'always');bar.awayFor(submit,'ready');
    showLanguages(changeLanguage);
    update();return documentView.show(firstPage);
  }
}
