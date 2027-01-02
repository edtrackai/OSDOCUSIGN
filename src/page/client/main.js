import { issueMessage } from './form-issues.js';
import { linkClient } from './api.js';
import { button, content, element, screen, status } from './dom.js';
import { errorMessage } from './logic.js';
import { signing } from './sign.js';
import { placement } from './place.js';
import { files } from './files.js';
import { captureLink } from './session.js';
import { showLook } from './look.js';
import { firstLanguage, showLanguages } from './language.js';
import { speak, words } from './words.js';

captureLink(window.location);
window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
window.addEventListener('hashchange', () => {
  if (location.hash) {
    captureLink(location);
    location.reload();
  }
});
const client = linkClient(window.location, message => { status.textContent = message; });
const logo = location.pathname.startsWith('/sign/') ? 'signingLogo' : location.pathname.startsWith('/files/') ? 'filesLogo' : 'placementLogo';
async function call(name, ...rest) {
  const answer = await client(name, ...rest);
  // Later answers come while somebody works on the page, which must not move then.
  if (answer?.look && !content.querySelector('input, canvas')) {
    // A line of its own, because the one below changes with what happens and the logo never stands without the name.
    let from = document.querySelector('#from');
    if (!from && answer.look.logo) {
      from = document.createElement('div');
      from.id = 'from';
      element('p', answer.senderName ?? answer.look.name, from);
      status.before(from);
    }
    showLook(answer.look, from, () => client(logo));
  }
  return answer;
}
let starting=false;
// Only for people who sign. The page for placing boxes is in English. Without the texts of another language, English has to do.
const first = logo === 'placementLogo' ? Promise.resolve() : speak(firstLanguage()).catch(() => {});
async function start() {
  if(starting)return;
  starting=true;
  await first;
  screen(words('page.loading'), words('page.wait'));
  try {
    const open = location.pathname.startsWith('/sign/') ? signing : location.pathname.startsWith('/files/') ? files : placement;
    await open(call);
  } catch (error) {
    showLanguages();
    screen(words('page.unavailable'), issueMessage(error)||errorMessage(error.code));
    if (error.code !== 'link_invalid') button(words('page.try_again'), content, start);
  } finally {starting=false;}
}
start();
