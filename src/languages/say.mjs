/**
 * Puts texts into words, in the browser and in the service. `texts` has one sentence for each name, or one for each
 * plural form. A wrong name is a mistake in the program, so it is never passed over in silence.
 */
export function speaker(texts, language) {
  const plural = new Intl.PluralRules(language);
  return (name, values = {}) => {
    if (!Object.hasOwn(texts, name)) throw new Error('There is no text with the name ' + name);
    const entry = texts[name], words = typeof entry === 'string' ? entry : entry[plural.select(values.count)] ?? entry.other;
    return words.replace(/\{(\w+)\}/g, (_, place) => {
      if (values[place] === undefined) throw new Error('The text ' + name + ' needs ' + place);
      return String(values[place]);
    });
  };
}
