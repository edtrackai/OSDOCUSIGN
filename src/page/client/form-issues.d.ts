import type {FieldInput} from '../../contract/index.js';
export function formIssues(error:unknown): {path:string;message:string;text?:{name:string;values?:Record<string,string|number>}}[];
export function placementIssues(error:unknown,fields:FieldInput[],signers:{key:string;name:string}[]):{index:number|null;control:string|null;message:string}[];
export function signingIssueLabel(path:string):string;
export function issueMessage(error:unknown):string;
