import { expect, it } from 'vitest';
import { mutationOutcome, navigationState, readingProgress, signingRequirements } from '../client/reading.js';

it('counts only fully drawn pages and withdraws a failed page on revisiting', () => {
  const progress = readingProgress(2);
  progress.record(1, true);
  progress.record(1, true);
  progress.record(2, false);
  expect(progress.remaining).toBe(1);
  progress.record(2, true);
  expect(progress.remaining).toBe(0);
  progress.record(1, false);
  expect(progress.remaining).toBe(1);
  progress.record(1, true);
  expect(progress.remaining).toBe(0);
});

it('invalidates all pages on a document rendering warning, including a late warning', () => {
  const progress = readingProgress(2);
  progress.record(1, true);
  progress.record(2, true);
  progress.invalidate();
  expect(progress.incomplete).toBe(true);
  expect(progress.remaining).toBe(2);
  progress.record(2, true);
  expect(progress.remaining).toBe(2);
});

it('allows navigation and retry only when there is no outstanding render', () => {
  expect(navigationState(2, 3, true, true)).toEqual({ previous: false, next: false, retry: false });
  expect(navigationState(2, 3, false, true)).toEqual({ previous: true, next: true, retry: true });
  expect(navigationState(1, 3, false, false)).toEqual({ previous: false, next: true, retry: false });
  expect(navigationState(3, 3, false, false)).toEqual({ previous: true, next: false, retry: false });
});

it('explains every missing signing requirement and when signing is ready', () => {
  expect(signingRequirements(3, 3, false, false, false).map(each => each.message)).toEqual([
    'Read 3 pages', 'Add your signature', 'Tick the box to agree',
  ]);
  expect(signingRequirements(1, 3, true, true, false).map(each => each.message)).toEqual(['Read 1 more page']);
  expect(signingRequirements(1, 1, true, true, false).map(each => each.message)).toEqual(['Read 1 page']);
  expect(signingRequirements(0, 3, true, true, false).map(each => each.message)).toEqual([]);
  expect(signingRequirements(0, 3, true, true, true).map(each => each.message)).toEqual(['Sending…']);
});

it('names only an action whose delivery was uncertain', () => {
  const outcome = mutationOutcome();
  expect(outcome.failure('submitSignature','link_invalid')).toBeNull();
  expect(outcome.failure('submitSignature','connection')).toBeNull();
  expect(outcome.failure('decline','invalid_request')).toBeNull();
  expect(outcome.failure('decline','link_invalid')).toBe('submitSignature');
  expect(mutationOutcome(outcome.snapshot()).failure('decline','link_invalid')).toBe('submitSignature');
  expect(mutationOutcome().failure('decline','link_invalid')).toBeNull();
});

it('restores only valid page numbers and finds the next unread page', () => {
  const progress = readingProgress(4, [1,3,9,0]);
  expect(progress.remaining).toBe(2);
  expect(progress.nextUnread(3)).toBe(4);
  progress.record(4,true);
  expect(progress.nextUnread(4)).toBe(2);
  expect(progress.snapshot()).toEqual([1,3,4]);
});

it('does not count small text or an unsharp render at fit size', async () => {
  const {pageReadable}=await import('../client/reading.js');
  expect(pageReadable(7,.6,false,true)).toBe(false);
  expect(pageReadable(10,2,false,false)).toBe(false);
  expect(pageReadable(10,1.25,false,true)).toBe(true);
  expect(pageReadable(7,1.5,true,true)).toBe(false);
  expect(pageReadable(7,2,true,true)).toBe(true);
  expect(pageReadable(null,1.25,true,true)).toBe(true);
});

it('uses the twentieth visible character rather than a tiny footnote or invisible spacing', async () => {
  const {readableTextSize} = await import('../client/reading.js');
  expect(readableTextSize([{str:'1',height:2},{str:'\u200b \u200b'.repeat(20),height:1},{str:'ordinary contract wording',height:12}])).toBe(12);
  expect(readableTextSize([{str:'tiny clause with twenty letters',height:4},{str:'ordinary contract wording',height:12}])).toBe(4);
  expect(readableTextSize([{str:'\u200b ',height:1}])).toBeNull();
  expect(readableTextSize([{str:'Short',height:8}])).toBe(8);
  expect(readableTextSize([{str:'\uE000'.repeat(20),height:4},{str:'ordinary contract wording',height:12}])).toBe(4);
  expect(readableTextSize([{str:'\uFE0F'.repeat(20),height:1},{str:'ordinary contract wording',height:12}])).toBe(12);
});

it('discloses text that cannot be made readable even at maximum zoom, while sizing the rest',async()=>{
  const {readingText}=await import('../client/reading.js');
  const result=readingText([{str:'Schedule A (Form 1040)',height:.01},{str:'ordinary contract wording',height:12},{str:'other hidden label',height:0}],30,30);
  expect(result).toEqual({smallest:12,tooSmall:'Schedule A (Form 1040)\nother hidden label'});
  expect(readingText([{str:'only tiny text',height:.01}],30,30)).toEqual({smallest:null,tooSmall:'only tiny text'});
  expect(readingText([{str:'ordinary contract wording',height:12}],30,30)).toEqual({smallest:12,tooSmall:''});
});

it('selects a readable zoom directly and keeps the current zoom when already readable',async()=>{
  const {recommendedZoom,zoomLevels}=await import('../client/reading.js');
  expect(zoomLevels[recommendedZoom(8,.5,0)]).toBe(3);
  expect(zoomLevels[recommendedZoom(8,.5,4)]).toBe(4);
  expect(zoomLevels[recommendedZoom(null,.5,0)]).toBe(3);
  expect(recommendedZoom(12,2,0)).toBe(0);
});

it('clears shared caches after a bounded number of page renders without changing read progress',async()=>{
  const {pageRenderBudget}=await import('../client/reading.js');
  const budget=pageRenderBudget(3), progress=readingProgress(8);
  for(let page=1;page<=3;page++) { expect(budget.exhausted).toBe(false);budget.record();progress.record(page,true); }
  expect(budget.exhausted).toBe(true);
  budget.reset();
  expect(budget.exhausted).toBe(false);
  expect(progress.snapshot()).toEqual([1,2,3]);
});

it('keeps an earlier uncertain submission when a later attempt is explicitly refused',()=>{
  const outcome=mutationOutcome();
  outcome.failure('submitSignature','connection');
  outcome.failure('submitSignature','invalid_request');
  expect(outcome.snapshot()).toEqual(['submitSignature']);
  expect(outcome.failure('submitSignature','link_invalid')).toBe('submitSignature');
});

it('treats an unconfirmed internal error as uncertain without treating a definite refusal as sent',()=>{
  const outcome=mutationOutcome();
  outcome.failure('submitSignature','internal_error');
  outcome.failure('decline','invalid_request');
  expect(outcome.snapshot()).toEqual(['submitSignature']);
});

it('discloses a short one-point payment amount when ordinary text permits reading',async()=>{
  const {readingText,pageReadable}=await import('../client/reading.js');
  const result=readingText([{str:'Please pay the amount shown.',height:24},{str:'£9,999.99',height:1}],96,1.5);
  expect(pageReadable(result.smallest,1.5,true,true)).toBe(true);
  expect(result.tooSmall).toBe('£9,999.99');
});
it.each([19,20])('keeps the twentieth-character rule but discloses all %s small characters',async count=>{
  const {readingText,pageReadable}=await import('../client/reading.js');
  const amount='1'.repeat(count),items=[{str:amount,height:1},{str:'Ordinary agreement wording',height:24}];
  const result=readingText(items,96,1.5);
  expect(pageReadable(result.smallest,1.5,true,true)).toBe(count===19);
  expect(result.tooSmall).toBe(amount);
  expect(readingText(items,96,12).tooSmall).toBe('');
});
it('discloses several short runs in page order, including text too small at any zoom',async()=>{
  const {readingText}=await import('../client/reading.js');
  const items=[{str:'£500',height:1},{str:'Ordinary agreement wording',height:24},{str:'due',height:3},{str:'¹',height:6},{str:'tiny',height:.01}];
  expect(readingText(items,96,1.5)).toEqual({smallest:24,tooSmall:'£500\ndue\n¹\ntiny'});
  expect(readingText(items,96,3).tooSmall).toBe('£500\ndue\ntiny');
});
it('discloses a superscript without forcing a higher zoom',async()=>{
  const {readingText}=await import('../client/reading.js');
  expect(readingText([{str:'Ordinary agreement wording',height:24},{str:'2',height:6}],96,1.5)).toEqual({smallest:24,tooSmall:'2'});
});
it('requires a readable zoom for a page containing only small text, or discloses it all at maximum zoom',async()=>{
  const {readingText,pageReadable}=await import('../client/reading.js');
  const items=[{str:'Only',height:1}];
  let result=readingText(items,96,1.5);expect(pageReadable(result.smallest,1.5,true,true)).toBe(false);expect(result.tooSmall).toBe('Only');
  result=readingText(items,96,12);expect(pageReadable(result.smallest,12,true,true)).toBe(true);expect(result.tooSmall).toBe('');
  result=readingText([{str:'Only',height:.01}],96,96);expect(result).toEqual({smallest:null,tooSmall:'Only'});
});
