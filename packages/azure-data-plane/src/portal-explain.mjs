import { errorCatalog } from '../../core/src/error-catalog.mjs';

const escape = value => String(value).replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`);
const frame = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:15px/1.55 system-ui,sans-serif;max-width:720px;margin:32px auto;padding:0 18px}dt{font-weight:600;margin-top:14px}dd{margin:2px 0}li{margin:3px 0}</style></head><body>
<h1>${title}</h1>${body}</body></html>`;

/** The portal page for one error code, or the list of codes without one, as { status, page }. */
export function explainPage(code) {
  const catalog = errorCatalog();
  const list = '<p><a href="/explain">All error codes</a></p>';
  if (code === null) {
    return { status: 200, page: frame('Error codes', `<ul>${Object.keys(catalog).sort().map(name => `<li><a href="/explain?code=${name}">${name}</a></li>`).join('')}</ul>`) };
  }
  if (!Object.hasOwn(catalog, code)) return { status: 404, page: frame('No entry', `<p>The error catalog has no entry for ${escape(code)}.</p>${list}`) };
  const { cause, fix, local, emulatorOnly, unconfirmed, docs } = catalog[code];
  const rows = [['Cause', escape(cause)], ['Fix', escape(fix)], ...(local ? [['In GlobalStack', escape(local)]] : []),
    ...(emulatorOnly ? [['Origin', 'Only GlobalStack answers with this code. Azure does not.']] : []),
    ...(unconfirmed ? [['Source', 'Not confirmed by a Microsoft page or a recorded Azure answer.']] : []), ...(docs ? [['See', `<a href="${escape(docs)}">${escape(docs)}</a>`]] : [])];
  return { status: 200, page: frame(code, `<dl>${rows.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join('')}</dl>${list}`) };
}
