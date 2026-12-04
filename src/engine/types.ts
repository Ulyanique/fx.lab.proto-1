export type PortType = 'particles' | 'layer' | 'float';
export type RampStop = { p: number; c: string };
export type ParamValue = number | string | boolean | RampStop[];

export interface ParamDef {
  key: string;
  label: string;
  type: 'float' | 'select' | 'bool' | 'ramp' | 'color';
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
}

export interface GLink {
  id: string;
  from: string;
  to: string;
  port: string;
}

export interface Graph {
  version: number;
  name: string;
  nodes: GNode[];
  links: GLink[];
}
