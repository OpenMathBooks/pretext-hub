// Thin "instructor resources" bar injected into every HTML page of a
// published build. serveMaterials adds
//   <script src="/omb-banner.js" defer data-book-id=… data-book-title=…
//           data-slot=… data-build-title=…></script>
// before </head>. Rendered inside a shadow root so the book's own CSS can't
// restyle it (and ours can't leak into the book).
(function () {
  var script = document.currentScript;
  if (!script) return;                       // re-run by a knowl/XHR loader
  if (window.self !== window.top) return;    // embedded interactive/iframe
  if (document.getElementById("omb-instructor-bar")) return;

  var bookId = script.getAttribute("data-book-id") || "";
  var bookTitle = script.getAttribute("data-book-title") || bookId;
  var slot = script.getAttribute("data-slot") || "";
  var buildTitle = script.getAttribute("data-build-title") ||
    (slot.charAt(0).toUpperCase() + slot.slice(1)).replace(/[_-]+/g, " ");

  function render() {
    var host = document.createElement("div");
    host.id = "omb-instructor-bar";
    var root = host.attachShadow({ mode: "open" });

    var style = document.createElement("style");
    style.textContent =
      ":host { display: block; width: 100%; }" +
      "@media print { :host { display: none; } }" +
      ".bar { box-sizing: border-box; display: flex; align-items: center; gap: 0.9rem;" +
      "  min-height: 32px; padding: 4px 14px; background: #1a1a2e; color: #e8e8f0;" +
      "  font: 13px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif; }" +
      "a.back { color: #fff; text-decoration: none; white-space: nowrap; padding: 2px 10px;" +
      "  border: 1px solid rgba(255,255,255,0.35); border-radius: 4px; }" +
      "a.back:hover, a.back:focus-visible { background: rgba(255,255,255,0.12); }" +
      ".label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }" +
      ".label strong { color: #fff; font-weight: 600; }" +
      ".sep { opacity: 0.5; margin: 0 0.35rem; }";

    var bar = document.createElement("div");
    bar.className = "bar";
    bar.setAttribute("role", "banner");

    var back = document.createElement("a");
    back.className = "back";
    back.href = "/book/" + encodeURIComponent(bookId);
    back.textContent = "← All materials";
    back.title = "Back to the instructor materials for " + bookTitle;

    var label = document.createElement("span");
    label.className = "label";
    label.appendChild(document.createTextNode("Instructor resources for "));
    var strong = document.createElement("strong");
    strong.textContent = bookTitle;
    label.appendChild(strong);
    if (buildTitle) {
      var sep = document.createElement("span");
      sep.className = "sep";
      sep.textContent = "·";
      label.appendChild(sep);
      label.appendChild(document.createTextNode(buildTitle));
    }

    bar.appendChild(back);
    bar.appendChild(label);
    root.appendChild(style);
    root.appendChild(bar);
    document.body.insertBefore(host, document.body.firstChild);
  }

  if (document.body) render();
  else document.addEventListener("DOMContentLoaded", render);
})();
