import { describe, expect, it } from 'vitest';
import { MARK_MAX_BYTES, sanitiseMark } from '../../../src/lib/svg-mark.js';

const ok = (source: string): string => {
  const res = sanitiseMark(source);
  if (!res.ok) throw new Error(`refused: ${res.problem}`);
  return res.svg;
};
const problem = (source: string): string => {
  const res = sanitiseMark(source);
  if (res.ok) throw new Error(`accepted: ${res.svg}`);
  return res.problem;
};
const wrap = (inner: string, attrs = 'viewBox="0 0 24 24"'): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}</svg>`;

describe('REQ-511: integration mark sanitiser', () => {
  it('REQ-511: keeps shapes, paint and gradients, and writes them out from the parse', () => {
    const source = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Generator: an editor -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
     xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" viewBox="0 0 24 24" width='24' height="24">
  <title>Shop</title>
  <metadata><rdf:RDF><cc:Work/></rdf:RDF></metadata>
  <sodipodi:namedview pagecolor="#fff"/>
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ff0"/><stop offset="1" style="stop-color:#f00;stop-opacity:.5"/>
    </linearGradient>
  </defs>
  <g inkscape:label="Layer" transform="translate(1 1)" data-name="x" class="c">
    <path d="M0 0L10 10Z" fill="url(#g)" style="fill-rule: evenodd; font-family: Arial"/>
    <circle cx="12" cy="12" r="4" fill="#123" onload="alert(1)x" />
  </g>
</svg>`;
    // onload is refused, so drop it and check the rest round-trips.
    expect(problem(source)).toBe('the onload attribute on <circle>');
    const svg = ok(source.replace(' onload="alert(1)x"', ''));
    expect(svg).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">' +
        '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="#ff0"/><stop offset="1" stop-color="#f00" stop-opacity=".5"/>' +
        '</linearGradient></defs>' +
        '<g transform="translate(1 1)">' +
        '<path d="M0 0L10 10Z" fill="url(#g)" fill-rule="evenodd"/>' +
        '<circle cx="12" cy="12" r="4" fill="#123"/>' +
        '</g></svg>',
    );
    // What it writes, it accepts again unchanged.
    expect(ok(svg)).toBe(svg);
  });

  it('REQ-511: refuses everything that runs, links, embeds or styles by selector', () => {
    const cases: Array<[string, string]> = [
      [wrap('<script>alert(1)</script>'), 'the <script> element'],
      [wrap('<foreignObject><div/></foreignObject>'), 'the <foreignObject> element'],
      [wrap('<style>path{fill:red}</style>'), 'the <style> element'],
      [wrap('<image href="https://x.test/a.png"/>'), 'the <image> element'],
      [wrap('<use href="#a"/>'), 'the <use> element'],
      [wrap('<a href="https://x.test"><path d="M0 0"/></a>'), 'the <a> element'],
      [wrap('<animate attributeName="d"/>'), 'the <animate> element'],
      [wrap('<path d="M0 0" onclick="x()"/>'), 'the onclick attribute on <path>'],
      [wrap('<path d="M0 0" ONLOAD="x()"/>'), 'the ONLOAD attribute on <path>'],
      [wrap('<linearGradient xlink:href="#b"/>'), 'the xlink:href attribute on <linearGradient>'],
      [wrap('<linearGradient href="#b"/>'), 'the href attribute on <linearGradient>'],
      [
        wrap('<path d="M0 0" fill="url(https://x.test/p.svg#a)"/>'),
        "a url() in fill that isn't url(#id)",
      ],
      [wrap('<path d="M0 0" fill="url( data:x )"/>'), 'the fill value'],
      [
        wrap('<path d="M0 0" style="fill:url(//x.test/a)"/>'),
        "a url() in fill that isn't url(#id)",
      ],
      [
        wrap('<path d="M0 0" style="fill:expression(alert(1))"/>'),
        'the expression() function in fill',
      ],
      [
        wrap(`<path d="M0 0" mask="image-set('https://x.test/a.png' 1x)"/>`),
        'the image-set() function in mask',
      ],
      [
        wrap(`<path d="M0 0" style="mask:-webkit-image-set('//x.test/a' 1x)"/>`),
        'the -webkit-image-set() function in mask',
      ],
      [wrap(`<path d="M0 0" mask="src('https://x.test/a')"/>`), 'the src() function in mask'],
      [wrap('<path d="M0 0" fill="var(--a)"/>'), 'the var() function in fill'],
      [wrap('<path d="M0 0" style="@import url(x)"/>'), 'a style declaration without a colon'],
      [wrap('<path d="M0 0" style="fill:red}path{fill:blue"/>'), 'a style rule'],
      [wrap('<path d="M0 0" fill="r\\65 d"/>'), 'the fill value holds \\, < or >'],
      [wrap('<path d="M0 0" fill="javascript&#58;x"/>'), 'the fill value'],
      [
        `<!DOCTYPE svg [<!ENTITY a "aaaa">]>${wrap('<path d="&a;"/>')}`,
        'a DOCTYPE, entity declaration or CDATA section',
      ],
      [wrap('<path d="&a;"/>'), 'the entity &a;'],
      [wrap('<![CDATA[<script>x</script>]]>'), 'a DOCTYPE, entity declaration or CDATA section'],
      [wrap('<?php echo 1 ?>'), 'a processing instruction'],
      [
        `<?xml-stylesheet href="https://x.test/a.css"?>${wrap('<path d="M0"/>')}`,
        'a processing instruction',
      ],
      [wrap('<title><a></b></title><path d="M0"/>'), '</b> inside dropped metadata'],
      [wrap('<path d="M0" id="&#xD800;"/>'), 'the entity &#xD800;'],
      [
        '<svg xmlns="http://www.w3.org/1999/xhtml" viewBox="0 0 1 1"><path d="M0 0"/></svg>',
        'the namespace http://www.w3.org/1999/xhtml',
      ],
      ['<html><svg/></html>', 'the <html> element'],
      ['<path d="M0 0"/>', 'a root other than <svg>'],
      [`${wrap('<path d="M0 0"/>')}<svg/>`, 'content after the <svg> element'],
      [wrap('<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>'), 'an <svg> inside the mark'],
      [wrap('<g><path d="M0 0"/>'), '</svg> closing <g>'],
      ['<svg viewBox="0 0 1 1"><g><path d="M0"/></g>', 'an unclosed <svg>'],
      [wrap('<g></path></g>'), '</path> closing <g>'],
      [wrap('<path d=M0/>'), 'the attribute d without quotes'],
      [wrap('<path d="M0 0" d2/>'), 'the attribute d2 on <path> without a value'],
      [wrap('<path d="a & b"/>'), 'a bare & (write &amp;)'],
      [wrap('<path d="M0 0" fill="&#0;"/>'), 'the entity &#0;'],
      ['<?xml version="1.0" encoding="ISO-8859-1"?><svg/>', 'an encoding other than UTF-8'],
      [wrap('<path d="M0"/>', ''), 'the <svg> needs a viewBox, or a width and a height'],
      [wrap(''), 'the <svg> draws nothing'],
      [wrap('<defs><linearGradient id="g"/></defs>'), 'the <svg> draws nothing'],
      ['', 'no <svg> element'],
      ['hello', 'text outside the <svg> element'],
    ];
    expect(cases.map(([source]) => problem(source))).toEqual(cases.map(([, expected]) => expected));
  });

  it('REQ-511: bounds the size, the depth and the element count', () => {
    expect(problem(wrap(`<path d="${'M0 0 '.repeat(MARK_MAX_BYTES / 5)}"/>`))).toBe(
      'the file is over 32 KiB',
    );
    expect(problem(wrap(`${'<g>'.repeat(40)}<path d="M0"/>${'</g>'.repeat(40)}`))).toBe(
      'nesting deeper than 32',
    );
    expect(problem(wrap('<path d="M0"/>'.repeat(2001)))).toBe('more than 2000 elements');
    // Text inside an allowed element has nowhere to go, so it is dropped.
    expect(ok(wrap('<g>loose words<path d="M0"/></g>'))).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g><path d="M0"/></g></svg>',
    );
  });

  it('REQ-511: escapes what it writes, so a decoded value can never close its quote', () => {
    const svg = ok(wrap('<path id="a&quot;b&amp;c" d="M0 0"/>'));
    expect(svg).toContain('id="a&quot;b&amp;c"');
    expect(ok(svg)).toBe(svg);
  });

  it('REQ-511: a style declaration wins over a presentation attribute, as it does in a browser', () => {
    const expected =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0" fill="blue"/></svg>';
    expect(ok(wrap('<path d="M0" fill="red" style="fill:blue"/>'))).toBe(expected);
    expect(ok(wrap('<path d="M0" style="fill:blue" fill="red"/>'))).toBe(expected);
  });

  it('REQ-511: keeps long paths, whitespace references, emoji ids, colours and transforms', () => {
    const long = 'M0 0 '.repeat(2000);
    expect(ok(wrap(`<path d="${long}"/>`))).toContain(long.trim());
    const spaced = ok(wrap('<path d="M0&#9;0&#10;L1&#13;1"/>'));
    expect(spaced).toContain('d="M0&#9;0&#10;L1&#13;1"');
    expect(ok(spaced)).toBe(spaced);
    expect(ok(wrap('<path id="🐾" d="M0"/>'))).toContain('id="🐾"');
    expect(ok(wrap('<path id="logo(1)" d="M0"/>'))).toContain('id="logo(1)"');
    expect(
      ok(
        wrap(
          '<path d="M0" fill="rgba(1,2,3,.5)" stroke="hsl(10 20% 30%)" transform="rotate(4) skewX(2)"/>',
        ),
      ),
    ).toContain('transform="rotate(4) skewX(2)"');
  });

  it('REQ-511: refuses a file that fits as sent but is over 32 KiB once written out', () => {
    // Each " becomes &quot; on the way out, six times its size.
    const quotes = '"'.repeat(6000);
    expect(problem(wrap(`<path d="M0" id='${quotes}'/>`))).toBe(
      'the file is over 32 KiB once written out',
    );
  });
});
