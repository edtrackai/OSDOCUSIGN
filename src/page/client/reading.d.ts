export function readingProgress(total: number, restored?: number[]): {
  record(number: number, complete: boolean): void;
  invalidate(): void;
  reset(): void;
  snapshot(): number[];
  nextUnread(current: number): number | null;
  readonly remaining: number;
  readonly incomplete: boolean;
};
export function navigationState(current: number, total: number, loading: boolean, failed: boolean): {
  previous: boolean; next: boolean; retry: boolean;
};
export function signingRequirements(remaining: number, total: number, signature: boolean, consent: boolean, busy: boolean): { step: 'busy' | 'read' | 'sign' | 'agree'; message: string }[];
export function mutationOutcome(restored?:string[]): {snapshot():string[];failure(action: string, code: unknown): string | null};

export function pageReadable(smallest:number|null,density:number,zoomed:boolean,sharp:boolean):boolean;

export function readableTextSize(items: {str?:string;height?:number}[]):number|null;

export const zoomLevels: readonly number[];
export function readingText(items: {str?:string;height?:number}[],maxDensity:number,density:number): {smallest:number|null;tooSmall:string};
export function recommendedZoom(smallest:number|null,fitDensity:number,current:number):number;
export function pageRenderBudget(limit?:number):{record():void;reset():void;readonly exhausted:boolean};
