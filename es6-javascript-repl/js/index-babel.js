document.addEventListener('DOMContentLoaded', function () {
  initConsole();

  var repl_evaluate = window.repl.evaluate;

  window.repl.evaluate = function(code) {
    if (code) code = Babel.transform(code, { presets: ["env"] }).code;

    return repl_evaluate(code);
  }
});
