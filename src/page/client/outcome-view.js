import { printableTime } from './logic.js';
import { words, wordsAt } from './words.js';

/** The current recorded outcome, or null when the signer may continue. */
export function outcomePresentation(view) {
  const signed=view.signedAt?words('outcome.you_signed',{time:printableTime(view.signedAt)})+' ':view.signerStatus==='signed'?words('outcome.recorded')+' ':'';
  const ended=view.endedAt&&printableTime(view.endedAt);
  const show=(title,message)=>({title:words('outcome.'+title),message});
  if(view.requestStatus==='voided')return view.completionFailed
    ? show('ended',signed+wordsAt('outcome.no_pdf',ended))
    : show('cancelled',signed+wordsAt('outcome.was_cancelled',ended));
  if(view.requestStatus==='expired')return show('expired',signed+wordsAt('outcome.has_expired',ended));
  if(view.requestStatus==='declined')return view.signerStatus==='declined'?show('decline_recorded',wordsAt('outcome.you_declined',view.declinedAt?printableTime(view.declinedAt):ended)):show('declined',signed+wordsAt('outcome.other_declined',ended));
  if(view.requestStatus==='completed')return show('completed',signed+wordsAt('outcome.files_ready',ended));
  if(view.requestStatus==='completing')return show('signature_recorded',signed+words(view.completionFailed?'outcome.no_pdf_yet':'outcome.preparing'));
  if(view.signerStatus==='signed')return show('signature_recorded',signed+words('outcome.waiting'));
  if(view.signerStatus==='declined')return show('decline_recorded',words('outcome.your_decline'));
  return null;
}
