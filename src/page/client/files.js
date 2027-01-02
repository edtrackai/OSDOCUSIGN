import { issueMessage } from './form-issues.js';
import { button, content, element, screen } from './dom.js';
import { showLanguages } from './language.js';
import { errorMessage, printableTime, saveBytes, verifyFile } from './logic.js';
import { speak, words } from './words.js';

export async function files(call) {
  const view = await call('openFiles');
  await speak(view.language);
  show(call, view);
}
function show(call, view) {
  screen(view.title, words('files.about', { name: view.signerName, sender: view.senderName }), true);
  // Only for this window. The emails are already sent.
  showLanguages(async code => { await speak(code); show(call, view); return ''; });
  element('p', words('files.times', { completed: printableTime(view.completedAt), expires: printableTime(view.expiresAt) }), content);
  element('p', words('files.proof_note'), content);
  for (const entry of view.files) {
    const section = element('section',undefined,content), label = words('files.' + entry.file);
    element('h2',label,section);
    element('p',words('files.size', { size: Math.ceil(entry.size/1024) }),section);
    const feedback = element('p','',section);
    feedback.setAttribute('role','status');
    let busy = false;
    const download = button(words('files.download', { file: label }),section,async () => {
      if (busy) return;
      busy = true;
      download.setAttribute('aria-disabled','true');
      try {
        const bytes = await call('readSignedFile',undefined,{file:entry.file,progress:message=>{ feedback.textContent=message; }});
        await verifyFile(bytes,entry.size,entry.sha256);
        saveBytes(bytes,entry.file === 'proof' ? 'proof.json' : entry.file + '.pdf',entry.file === 'proof' ? 'application/json' : 'application/pdf');
        feedback.textContent=words('files.matches');
      } catch(error) { feedback.textContent=issueMessage(error)||errorMessage(error.code); }
      finally { busy=false;download.setAttribute('aria-disabled','false');download.focus(); }
    });
  }
}
