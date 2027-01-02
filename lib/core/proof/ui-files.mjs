// Which changed files make a review round a UI round (ux-reviewer runs, its findings are required at G3).
// A UI folder name (components/, pages/, ...) with a server/ or backend/ folder above it is server code, not UI (a server/
// folder below a UI folder stays UI); a UI file
// extension counts everywhere.
// workflows/parallel-review.js keeps a literal copy (workflows cannot load modules); a test keeps them equal.
export const UI_FILE = /\.(tsx|jsx|vue|svelte|astro|html?|css|scss|sass|less|ejs|hbs|handlebars|mustache|njk|nunjucks|pug|jade|liquid|twig|erb|haml|slim|jinja2?|j2|cshtml|razor)$|^(?:(?!(?:server|backend)\/)[^/]*\/)*(ui|components|pages|views|screens|layouts|partials|templates|routes|prototype)\//i;

export const isUiFile = (file) => UI_FILE.test(file);
