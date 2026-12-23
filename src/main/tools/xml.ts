/**
 * Going through XML from outside, in one pass that never turns back: each tag is
 * looked for from where the last one ended, so the time taken grows only with the
 * XML's length, however broken it is. A pattern running from a tag to the one that
 * closes it cannot promise that: for every tag nothing closes, it reads to the end.
 */

const GREATER_THAN = 0x3e;
const SLASH = 0x2f;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const SPACE = 0x20;

export interface XmlTag {
    /** Its name less any prefix: some writers put every element under `x:`. */
    name: string;
    /** Whether it is `</name>`. */
    closing: boolean;
    /** Whether it is `<name/>`, which holds nothing. */
    empty: boolean;
    /** What follows its name, for `attribute` to look in. */
    attributes: string;
    /** Where what comes after it starts. */
    end: number;
}

/** Every tag in `xml`, in order. Comments and CDATA sections are passed over. */
export function* tags(xml: string): Generator<XmlTag> {
    for (let at = xml.indexOf('<'); at !== -1;) {
        const section = sectionEnd(xml, at);
        if (section === undefined) {
            const tag = tagAt(xml, at);
            if (!tag) return;
            yield tag;
            at = xml.indexOf('<', tag.end);
        } else {
            at = xml.indexOf('<', section);
        }
    }
}

/** The tag that opens at `at`, or null when it never ends. */
function tagAt(xml: string, at: number): XmlTag | null {
    const closing = xml.charCodeAt(at + 1) === SLASH;
    const start = at + (closing ? 2 : 1);
    let nameEnd = -1;
    for (let end = start; end < xml.length; end++) {
        const code = xml.charCodeAt(end);
        if (nameEnd === -1 && (code <= SPACE || code === SLASH || code === GREATER_THAN)) nameEnd = end;
        if (code === DOUBLE_QUOTE || code === SINGLE_QUOTE) {
            // A `>` inside a value is only text.
            end = xml.indexOf(xml.charAt(end), end + 1);
            if (end === -1) return null;
        } else if (code === GREATER_THAN) {
            const empty = !closing && xml.charCodeAt(end - 1) === SLASH;
            const name = xml.slice(start, nameEnd);
            return {
                name: name.slice(name.indexOf(':') + 1),
                closing,
                empty,
                attributes: xml.slice(nameEnd, end),
                end: end + 1,
            };
        }
    }
    return null;
}

/** Where the comment or CDATA section at `at` ends, the end of `xml` when nothing closes it, or undefined for neither. */
function sectionEnd(xml: string, at: number): number | undefined {
    const close = xml.startsWith('<!--', at) ? '-->' : xml.startsWith('<![CDATA[', at) ? ']]>' : undefined;
    if (!close) return undefined;
    const end = xml.indexOf(close, at + 4);
    return end === -1 ? xml.length : end + close.length;
}

/** The text from `from` up to the next tag. */
export function textAt(xml: string, from: number): string {
    let text = '';
    for (let at = from; ;) {
        const next = xml.indexOf('<', at);
        if (next === -1) return text + unescapeXml(xml.slice(at));
        text += unescapeXml(xml.slice(at, next));
        const section = sectionEnd(xml, next);
        if (section === undefined) return text;
        if (xml.startsWith('<![CDATA[', next)) text += xml.slice(next + 9, section - 3);
        at = section;
    }
}

// Tried only where a name starts: from inside a long one, it would read the rest of it again for every letter.
const ATTRIBUTE = /(?<![\w.:-])([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** One of a tag's attributes, by its name less any prefix. */
export function attribute(tag: XmlTag, name: string): string | undefined {
    for (const [, full = '', double, single] of tag.attributes.matchAll(ATTRIBUTE)) {
        if (full.slice(full.indexOf(':') + 1) === name) return unescapeXml(double ?? single ?? '');
    }
    return undefined;
}

const ENTITIES: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};

function unescapeXml(text: string): string {
    if (!text.includes('&')) return text;
    return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (whole, hex?: string, dec?: string, named?: string) => {
        if (named) return ENTITIES[named.toLowerCase()] ?? whole;
        const code = hex ? parseInt(hex, 16) : Number(dec);
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}
