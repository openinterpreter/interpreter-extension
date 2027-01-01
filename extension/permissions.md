# Chrome Web Store texts for the store extension

These texts are entered in the store dashboard. A new permission needs its reason there first. A new required permission with a warning makes Chrome switch the extension off for everyone until they accept it, so make it optional and ask for it on `src/store/welcome.html`. `APPROVED_PERMISSIONS` and `APPROVED_OPTIONAL` in `.github/cws/stage.py` list what the dashboard has.

## Single purpose

Lets the Interpreter desktop app, after the user approves it, read and operate the user's normal Chrome tabs to complete a task the user asked for.

## Permission reasons

| Permission | Reason |
| --- | --- |
| nativeMessaging (optional) | Asked for with the button "Connect to Interpreter" on the extension's own page. The only connection between the extension and the Interpreter desktop app on the same computer. Without it the extension cannot receive a request or return a result. |
| tabs | To list tabs, check that the right tab is still open, and open, switch to or close a tab for the user's task. |
| scripting | To read visible text, click, scroll, select and fill in text fields on the page. All functions are part of the package. |
| alarms | To try the connection again after about half a minute when the desktop app was not running. |
| contextMenus | To remove the right-click menu that earlier versions of this extension created. Nothing is added. |
| Host access, all sites | The user can ask for a task on any website, so the sites are not known in advance. The extension acts only after the user approves Chrome control in the app. |

## Remote code

No. All code is in the package. It loads no scripts and contacts no web address. The app sends fixed commands with plain values, never code.

## Data

Page text, tab titles and addresses go to the Interpreter app on the same computer, and from there to the AI provider that the user chose. The extension stores only a random install number and whether the user disconnected it.
