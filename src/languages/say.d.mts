/** One sentence, or one for each plural form. */
export type Texts = Record<string, string | Record<string, string>>;
export type Say = (name: string, values?: Record<string, string | number>) => string;
export function speaker(texts: Texts, language: string, english?: Say): Say;
