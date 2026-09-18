function toggleDarkTheme() {
  if (!window.repl) return;

  var element   = document.getElementById('dark-theme-toggle-container')
  var old_theme = element.className;
  var new_theme = (old_theme === 'base16-dark') ? 'eclipse' : 'base16-dark';

  element.className = new_theme;
  window.repl.setTheme(new_theme);
}

function initConsole() {
  var element = document.getElementById('console');
  var repl = new Console(element);
  repl.wrapLog(console);

  window.repl = repl;
}

document.addEventListener('DOMContentLoaded', function () {
  document.getElementById('dark-theme-toggle').addEventListener('click', toggleDarkTheme);
});
