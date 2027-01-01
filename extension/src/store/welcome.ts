// The extension's own page. It asks Chrome for the one optional permission,
// then shows whether the Interpreter app answers.
const permission: chrome.permissions.Permissions = { permissions: ['nativeMessaging'] }
type State = 'ask' | 'declined' | 'connecting' | 'open-app' | 'paused' | 'connected'

const button = document.querySelector<HTMLButtonElement>('#connect')!
let declined = false
let since = 0

function show(state: State) {
  if (document.body.dataset.state !== state) document.body.dataset.state = state
}

async function refresh(message: 'status' | 'connect' = 'status') {
  if (!await chrome.permissions.contains(permission)) {
    since = 0
    return show(declined ? 'declined' : 'ask')
  }
  since ||= Date.now()
  const reply = await chrome.runtime.sendMessage(message).catch(() => undefined) as
    { connected: boolean; paused: boolean } | undefined
  if (reply?.connected) return show('connected')
  if (reply?.paused && message === 'status') return show('paused')
  show(Date.now() - since < 4000 ? 'connecting' : 'open-app')
}

button.addEventListener('click', () => {
  // Chrome shows its question only as a direct answer to this click.
  void chrome.permissions.request(permission).then(yes => {
    declined = !yes
    since = 0
    return refresh(yes ? 'connect' : 'status')
  }).catch(() => {})
})

if (location.search === '?updated') document.body.classList.add('updated')
void refresh()
setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, 2000)
