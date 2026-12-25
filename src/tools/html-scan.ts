/**
 * One linear pass over an HTML document: tags with their attributes, text, and
 * raw blocks (script, style, svg...). Regexes over the whole page misread
 * ordinary markup (a description with an apostrophe was cut at the apostrophe,
 * a commented-out tag counted as real), and an unclosed tag made them scan to
 * the end once per match. Here nothing is scanned twice: when a comment, quote
 * or raw block never closes, that is found out once.
 */

export interface HtmlHandlers {
  /** Opening tag, name in lowercase. Attribute names are lowercase, values decoded. */
  open?(name: string, attrs: Map<string, string>): void;
  close?(name: string): void;
  /** Text between tags, not decoded. */
  text?(text: string): void;
  /** Content of an element whose inside is not page markup (see RAW), not decoded. */
  raw?(name: string, attrs: Map<string, string>, content: string): void;
}

/** noscript is here because its tracking pixels are not page images. */
const RAW = new Set(["script", "style", "title", "textarea", "noscript", "template", "svg", "iframe"]);

const TAG_NAME = /[a-zA-Z][^\s/>]*/y;
const ATTR = /([^\s"'>/=][^\s>/=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/y;

/** Named references that show up in titles and descriptions; the rest are left as they are. */
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", middot: "·", bull: "•",
  copy: "©", reg: "®", trade: "™", iquest: "¿", iexcl: "¡", euro: "€", ordf: "ª", ordm: "º", deg: "°", szlig: "ß",
};

/** &eacute;, &Ntilde;, &uuml;...: the letter plus its mark, joined in one character. */
const ACCENTED = /^([aeiouncy])(acute|grave|circ|tilde|uml|cedil|ring)$/i;
const MARKS: Record<string, string> = {
  acute: "\u0301", grave: "\u0300", circ: "\u0302", tilde: "\u0303", uml: "\u0308", cedil: "\u0327", ring: "\u030a",
};

/** Decodes each character reference once, so "&amp;lt;" gives "&lt;" and not "<". */
export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) {
      const accented = ACCENTED.exec(name);
      if (accented) return (accented[1] + MARKS[accented[2].toLowerCase()]).normalize("NFC");
      return NAMED[name.toLowerCase()] ?? whole;
    }
    const code = dec ? parseInt(dec, 10) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

export function scanHtml(html: string, on: HtmlHandlers): void {
  /** Raw elements already known to have no closing tag ahead: read as normal tags. */
  const unclosed = new Set<string>();
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      on.text?.(html.slice(i));
      return;
    }
    if (lt > i) on.text?.(html.slice(i, lt));

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) return;
      i = end + 3;
      continue;
    }

    const closing = html[lt + 1] === "/";
    TAG_NAME.lastIndex = lt + (closing ? 2 : 1);
    const nameMatch = TAG_NAME.exec(html);
    if (!nameMatch) {
      // <!doctype>, <?xml ...>, or a loose "<" in the text.
      const declaration = html[lt + 1] === "!" || html[lt + 1] === "?" || closing;
      const end = declaration ? html.indexOf(">", lt) : lt;
      if (end === -1) return;
      i = end + 1;
      continue;
    }

    const name = nameMatch[0].toLowerCase();
    const attrs = new Map<string, string>();
    let p = TAG_NAME.lastIndex;
    while (p < html.length && html[p] !== ">") {
      ATTR.lastIndex = p;
      const a = ATTR.exec(html);
      if (!a) {
        p++; // whitespace, "/" or a stray quote
        continue;
      }
      p = ATTR.lastIndex;
      const key = a[1].toLowerCase();
      // As in a browser, the first of two equal attributes wins.
      if (!closing && !attrs.has(key)) attrs.set(key, decodeEntities(a[2] ?? a[3] ?? a[4] ?? ""));
    }
    if (p >= html.length) return; // cut in the middle of a tag
    i = p + 1;

    if (closing) {
      on.close?.(name);
      continue;
    }

    if (RAW.has(name) && html[p - 1] !== "/" && !unclosed.has(name)) {
      const closeTag = new RegExp(`</${name}[\\s/>]`, "gi");
      closeTag.lastIndex = i;
      const c = closeTag.exec(html);
      if (c) {
        on.raw?.(name, attrs, html.slice(i, c.index));
        const end = html.indexOf(">", c.index);
        if (end === -1) return;
        i = end + 1;
        continue;
      }
      // A page cut at the read limit inside a script or style: the rest is code, not text.
      if (name === "script" || name === "style") return;
      unclosed.add(name);
    }
    on.open?.(name, attrs);
  }
}
