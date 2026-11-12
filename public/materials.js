// Shared helpers for rendering a book's materials list (items from
// GET /api/books/{id}), used by /book/ and /dashboard/.
var OMB = (function () {
  var FILE_TYPES = {
    pdf: "PDF", doc: "Word", docx: "Word", odt: "Document", rtf: "Document",
    ppt: "PowerPoint", pptx: "PowerPoint", key: "Keynote", odp: "Slides",
    xls: "Excel", xlsx: "Excel", ods: "Spreadsheet", csv: "CSV",
    ipynb: "Notebook", sage: "Sage", sagews: "Sage", py: "Python", r: "R", rmd: "R Markdown",
    tex: "LaTeX", bib: "BibTeX", ptx: "PreTeXt source", xml: "XML",
    html: "HTML", htm: "HTML", md: "Text", txt: "Text",
    zip: "ZIP", tgz: "Archive", gz: "Archive",
    png: "Image", jpg: "Image", jpeg: "Image", gif: "Image", svg: "Image", webp: "Image",
    mp4: "Video", mov: "Video", webm: "Video", mp3: "Audio", m4a: "Audio", wav: "Audio",
    ggb: "GeoGebra", nb: "Mathematica", m: "MATLAB",
  };

  function fileExt(name) {
    var base = name.split("/").pop();
    var dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  }

  // Short type label shown as a badge next to each item.
  function typeLabel(item) {
    if (item.kind === "build") return "PreTeXt Book";
    if (item.kind === "link") return "Link";
    var ext = fileExt(item.key);
    return FILE_TYPES[ext] || (ext ? ext.toUpperCase() : "File");
  }

  // CSS modifier for the badge color.
  function typeClass(item) {
    if (item.kind === "build") return "t-ptx";
    if (item.kind === "link") return "t-link";
    return fileExt(item.key) === "pdf" ? "t-pdf" : "t-file";
  }

  function slotLabel(slot) {
    var s = slot.replace(/[_-]+/g, " ");
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function displayTitle(item) {
    if (item.title) return item.title;
    if (item.kind === "build") return slotLabel(item.key);
    if (item.kind === "file") return item.key.split("/").pop();
    return "";
  }

  function href(bookId, item) {
    if (item.kind === "build") return "/b/" + bookId + "/" + item.key + "/";
    if (item.kind === "file") return "/b/" + bookId + "/files/" + encodeURIComponent(item.key).replace(/%2F/g, "/");
    if (item.kind === "link") return item.url;
    return null;
  }

  function fmtSize(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + " MB";
    if (bytes >= 1024) return Math.round(bytes / 1024) + " KB";
    return bytes + " B";
  }

  function hostOf(url) {
    try { return new URL(url).host.replace(/^www\./, ""); } catch (e) { return ""; }
  }

  // Muted detail text: size for files, update date for builds, site for links.
  function meta(item) {
    if (item.kind === "file") return fmtSize(item.size || 0);
    if (item.kind === "build") return "updated " + String(item.published || "").slice(0, 10);
    if (item.kind === "link") return hostOf(item.url);
    return "";
  }

  return { typeLabel: typeLabel, typeClass: typeClass, displayTitle: displayTitle,
           href: href, meta: meta, slotLabel: slotLabel };
})();
