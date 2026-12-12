import type { Key } from './anim';
import type { MeshAsset } from './meshsdf';

export type PortType = 'particles' | 'layer' | 'float';
export type RampStop = { p: number; c: string };
export type ParamValue = number | string | boolean | RampStop[];

export interface ParamDef {
  key: string;
  label: string;
  /** 'mesh': a built-in mesh key ('@knot'…) or an id in `Graph.meshes` */
  type: 'float' | 'select' | 'bool' | 'ramp' | 'color' | 'mesh';
  def: ParamValue;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  /** float params expose a socket by default */
  socket?: boolean;
  /** show only when another select param has one of the values */
  when?: { key: string; in: string[] };
}

export interface NodeDef {
  type: string;
  title: string;
  cat: 'Emitter' | 'Modifier' | 'Render' | 'Value' | 'Output';
  in?: { type: PortType; label: string; multi?: boolean };
  out?: PortType;
  params: ParamDef[];
}

export interface GNode {
  id: string;
  type: string;
  x: number;
  y: number;
  params: Record<string, ParamValue>;
  collapsed?: boolean;
  /** keyframed float params (see anim.ts); a wired socket still wins over the curve */
  anim?: Record<string, Key[]>;
}

export interface GLink {
  id: string;
  from: string;
  to: string;
  port: string;
}

/** Visual-only frame behind nodes: groups them (moving the frame moves contained nodes) and/or holds a note. */
export interface GFrame {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  /** optional comment text shown inside the frame */
  text: string;
  color: string;
}

export interface Graph {
  version: number;
  name: string;
  nodes: GNode[];
  links: GLink[];
  frames?: GFrame[];
  /** imported meshes used by Collider nodes, by id (see meshsdf.ts) */
  meshes?: Record<string, MeshAsset>;
}
