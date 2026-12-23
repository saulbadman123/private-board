// A few words to name a post in a list or a link. Plain text: the caller escapes it.
export function shorten(text: string): string {
  const words=text.trim().split('\n')[0].trim(),chars=[...words];
  if(chars.length<=60)return words;
  const cut=chars.slice(0,60).join('');
  return `${cut.replace(/\s+\S*$/,'')||cut}…`;
}
