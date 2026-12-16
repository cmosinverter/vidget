// Minimal XML reader for MPD manifests. Service workers have no DOMParser.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const decode = (s) => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? whole;
  const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});

const local = (name) => name.slice(name.indexOf(':') + 1);

export function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<![^>]*>|<\/([^\s>]+)\s*>|<([^\s\/>]+)((?:"[^"]*"|'[^']*'|[^"'>])*)>|([^<]+)/g;
  for (const m of text.matchAll(token)) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const node = { name: local(m[3]), attrs: {}, children: [], text: '' };
      for (const a of m[4].matchAll(/([^\s=\/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        node.attrs[local(a[1])] = decode(a[2] ?? a[3]);
      }
      top.children.push(node);
      if (!m[4].endsWith('/')) stack.push(node);
    } else if (m[5]) top.text += decode(m[5]);
  }
  return root;
}

export const kids = (node, name) => node.children.filter((c) => c.name === name);
export const kid = (node, name) => node.children.find((c) => c.name === name);
