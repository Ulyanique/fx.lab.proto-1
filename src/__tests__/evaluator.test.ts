import { describe, expect, it } from 'vitest';
import { normalizeGraph } from '../engine/defs';
import { Evaluator } from '../engine/evaluator';

const ev = (nodes: unknown[], links: unknown[] = []) => {
  const e = new Evaluator();
  e.setGraph(normalizeGraph({ nodes, links }));
  return e;
};

describe('Evaluator', () => {
  it('evaluates math chains wired into sockets', () => {
    const e = ev(
      [
        { id: 'a', type: 'value', params: { v: 3 } },
        { id: 'b', type: 'value', params: { v: 4 } },
        { id: 'm', type: 'math', params: { op: 'Add' } },
        { id: 'p', type: 'math', params: { op: 'Mul', b: 10 } },
      ],
      [
        { from: 'a', to: 'm', port: 'a' },
        { from: 'b', to: 'm', port: 'b' },
        { from: 'm', to: 'p', port: 'a' },
      ],
    );
    e.frame(0);
    expect(e.value('m')).toBe(7);
    expect(e.value('p')).toBe(70);
  });

  it('guards against division by zero', () => {
    const e = ev([{ id: 'd', type: 'math', params: { op: 'Div', a: 1, b: 0 } }]);
    e.frame(0);
    expect(e.value('d')).toBe(0);
  });

  it('follows time and envelope shapes', () => {
    const e = ev([
      { id: 't', type: 'time', params: { speed: 2, offset: 1 } },
      { id: 'env', type: 'envelope', params: { delay: 1, attack: 1, hold: 1, decay: 1, curve: 1, amp: 10 } },
    ]);
    e.frame(0.5);
    expect(e.value('t')).toBe(2);
    expect(e.value('env')).toBe(0);
    e.frame(1.5);
    expect(e.value('env')).toBeCloseTo(5);
    e.frame(2.5);
    expect(e.value('env')).toBe(10);
    e.frame(3.5);
    expect(e.value('env')).toBeCloseTo(5);
  });

  it('clamps remap when asked', () => {
    const e = ev([{ id: 'r', type: 'remap', params: { x: 2, inMin: 0, inMax: 1, outMin: 0, outMax: 10, clamp: true } }]);
    e.frame(0);
    expect(e.value('r')).toBe(10);
  });
});
