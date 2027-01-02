/**
 * Puts texts into words, in the browser and in the service. `texts` has one sentence for each name, or one for each
 * plural form. What is not there is said in English, by `english`, which is such a speaker itself. Without it a wrong
 * name is a mistake in the program, so it is never passed over in silence.
 */
export function speaker(texts, language, english) {
  const plural = new Intl.PluralRules(language);
  return (name, values = {}) => {
    if (!Object.hasOwn(texts, name)) { if (english) return english(name, values); throw new Error('There is no text with the name ' + name); }
    const entry = texts[name], words = typeof entry === 'string' ? entry : entry[plural.select(values.count)] ?? entry.other;
    return words.replace(/\{(\w+)\}/g, (_, place) => {
      if (values[place] === undefined) throw new Error('The text ' + name + ' needs ' + place);
      return String(values[place]);
    });
  };
}
