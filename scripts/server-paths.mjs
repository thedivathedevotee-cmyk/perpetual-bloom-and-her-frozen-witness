/* The local reader serves an explicit allowlist. Anything not named here,
   including build inputs, QA output, tooling and repository metadata, is
   unavailable without needing its own deny rule. */

const SERVED_FILES = new Set([
  'index.html',
  'data/book.enc.json',
  'data/story.config.json'
]);
const SERVED_DIRECTORIES = ['assets/', 'public/'];

/* Takes an already percent-decoded URL path, before any filesystem
   resolution. Matching is case-sensitive, so on case-insensitive filesystems
   a differently cased spelling is refused instead of aliased. */
export function isServedPath(decodedPath) {
  const relative = String(decodedPath).replaceAll('\\', '/').replace(/^\/+/, '') || 'index.html';
  const segments = relative.split('/');

  /* Dot segments and dotfiles (`..`, `.git`, `.env`). */
  if (segments.some((segment) => segment.startsWith('.'))) return false;
  /* Win32 folds trailing dots and spaces, and `:` opens an alternate data
     stream; both give a file a second spelling. */
  if (segments.some((segment) => /[. ]$|:/.test(segment))) return false;

  return SERVED_FILES.has(relative)
    || SERVED_DIRECTORIES.some((directory) => relative.startsWith(directory));
}
