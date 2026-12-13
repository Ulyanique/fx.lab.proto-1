import { describe, expect, it } from 'vitest';
import { normalizeGraph } from '../engine/defs';
import { PRESETS, clone } from '../engine/presets';
import { buildPlayerHtml, scriptSafe } from '../utils/htmlExport';

describe('standalone HTML export', () => {
  it('escapes script terminators in code', () => {
    const js = 'var a="</script><script>alert(1)</script>"; var b="<!-- x";';
    const out = scriptSafe(js);
    expect(out).not.toMatch(/<\/script/i);
    expect(out).not.toContain('<!--');
    // still the same JS strings
    expect(new Function(out + ' return a + b;')()).toBe('</script><script>alert(1)</script><!-- x');
  });

  it('inlines the effect so it round-trips, even with hostile names', () => {
    const g = normalizeGraph(clone(PRESETS.Campfire));
    g.name = 'Fire </script><b>"&';
    const html = buildPlayerHtml(g, 'window.X=1', { autoRotate: true });
    expect(html.match(/<\/script>/g)!.length).toBe(2); // inline JSON + runtime, nothing else
    const json = html.slice(html.indexOf('application/json">') + 18, html.indexOf('</script>'));
    expect(JSON.parse(json)).toEqual(g);
    expect(html).toContain('<title>Fire &lt;/script&gt;&lt;b&gt;&quot;&amp; — FXLAB</title>');
    expect(html).toContain('<fx-player controls autorotate>');
    // JSON element comes before the runtime so the element finds it on upgrade
    expect(html.indexOf('application/json')).toBeLessThan(html.indexOf('window.X=1'));
  });
});
