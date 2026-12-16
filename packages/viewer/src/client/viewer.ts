import { initBannerHeight } from "./banner-height.js";
import { initChangeMarks } from "./change-marks.js";
import { initChanges } from "./changes.js";
import { initCharts } from "./charts.js";
import { initCodeCopy } from "./code-copy.js";
import { initColumnResize } from "./column-resize.js";
import { initConfigEditor } from "./config-editor.js";
import { initCopyPath } from "./copy-path.js";
import { initDashboard } from "./dashboard.js";
import { initDiagnostics } from "./diagnostics.js";
import { initDiagrams } from "./diagrams.js";
import { initDiffExpand } from "./diff-expand.js";
import { initDisplaySettings } from "./display-settings.js";
import { initGraph, initLocalGraph } from "./graph.js";
import { initHistory } from "./history.js";
import { initImageZoom } from "./image-zoom.js";
import { initLiveReload, onServerEvent } from "./live-reload.js";
import { initNavigationFeedback } from "./navigation-feedback.js";
import { initOpenConfig } from "./open-config.js";
import { initOutlineSpy } from "./outline-spy.js";
import { initReview, refreshMarks } from "./review.js";
import { initSearch } from "./search.js";
import { initSourceLines } from "./source-lines.js";
import { initThemeToggle } from "./theme-toggle.js";
import { initViewMemory } from "./view-memory.js";

// The page works without these scripts: documents, links, the tree, highlighted code and search
// (as a results page) are all server-rendered. Each module adds one thing that needs a browser, and
// nothing on the page depends on any of them having run.

// Set only on a document page; a source-file page or a results page has no document of its own.
const documentPath =
  document.querySelector<HTMLMetaElement>('meta[name="wastech-doc"]')
    ?.content ?? undefined;

initThemeToggle();
initViewMemory();
initDisplaySettings();
initCopyPath();
initColumnResize();
initLiveReload(documentPath);
initNavigationFeedback();
initSourceLines();
initCodeCopy();
initImageZoom();
initDiagrams();
initCharts();
initGraph();
initLocalGraph();
initOutlineSpy();
initSearch();
initDiagnostics(documentPath);
initChanges();
initChangeMarks();
initBannerHeight();
initReview(documentPath);
// A mark saved on another page or tab: this page's boxes, statuses and count follow it.
onServerEvent("review", () => {
  void refreshMarks();
});
initHistory();
initDiffExpand();
initDashboard();
initConfigEditor();
initOpenConfig();
