console.log("Notion Math Converter content script loaded.");

// Block: $$...$$ (non-empty). Inline: $...$ but NOT currency like "$5 and $10".
// Currency is excluded by requiring the opening $ to be followed by a non-space,
// the closing $ to be preceded by a non-space, and crucially the closing $ to
// NOT be followed by a digit (so "$5 and $10" never matches).
const EQUATION_REGEX = /(\$\$[\s\S]+?\$\$|\$(?!\s)[^\n$]+?(?<!\s)\$(?!\d))/;
const TIMING = {
  // Wait after focusing an editable block so Notion registers the focus (milliseconds)
  FOCUS: 50,
  // Short pause for quick UI updates between small operations (select/delete/insertText)
  QUICK: 20,
  // Wait for dialogs/inputs to appear (Display Block only)
  DIALOG: 100,
  // Wait after a conversion for Notion to update the DOM before rescanning/continuing
  POST_CONVERT: 300,
  // Fallback timeout for MutationObserver waiting for toggle content to render
  TOGGLE_RENDER_TIMEOUT: 5000,
};

const api = typeof browser !== "undefined" ? browser : chrome;

// Event Listeners

api.runtime.onMessage.addListener((message) => {
  if (message.action === "convert") {
    convertMathEquations();
  }
});

document.addEventListener("keydown", (event) => {
  if (
    event.ctrlKey &&
    event.altKey &&
    (event.key === "M" || event.key === "m")
  ) {
    event.preventDefault();
    convertMathEquations();
  }
});

// Re-entrance guard — prevents concurrent conversions from double-triggering
let isConverting = false;

// Main Conversion Flow

async function convertMathEquations() {
  if (isConverting) return;
  isConverting = true;

  // Per-run memory of already-handled items, keyed by a STABLE id (block id +
  // text) — NOT by DOM node references or DOM attributes. Notion re-renders a
  // block on every edit, replacing its node objects and wiping any attribute we
  // set, so reference/attribute-based dedupe silently fails and the scan loop
  // spins forever (the page-freeze bug). A string key on data-block-id survives
  // those re-renders.
  const processedKeys = new Set();

  window.focus();
  await delay(50);

  injectCSS(
    'div[role="dialog"] { opacity: 0 !important; transform: scale(0.001) !important; } ' +
      ".notion-text-action-menu { opacity: 0 !important; transform: scale(0.001) !important; pointer-events: none !important; }"
  );

  try {
    await scanAndConvert(document.body, processedKeys);
  } finally {
    removeStyleTag();
    isConverting = false;
  }
}

// Stable identity helpers. Notion blocks carry a persistent data-block-id that
// outlives re-renders, so we dedupe by (block id + equation text) rather than
// by the volatile DOM node objects.
function blockIdOf(el) {
  const block = el && el.closest ? el.closest("[data-block-id]") : null;
  return block ? block.getAttribute("data-block-id") : null;
}

function equationKey(node, text) {
  return `eq|${blockIdOf(node.parentElement) || "noid"}|${text}`;
}

function toggleKey(toggleEl) {
  return `tg|${blockIdOf(toggleEl) || "noid"}`;
}

// Unified DOM-order scan: processes equations and folded toggles in the order
// they appear on the page, recursing into toggle content when encountered.

function findNextItem(root, processedKeys) {
  const equations = findEquations(root);
  const toggles = findFoldedToggles(root);

  const candidates = [];

  for (const eq of equations) {
    const match = eq.nodeValue.match(EQUATION_REGEX);
    if (!match) continue;
    const key = equationKey(eq, match[0]);
    if (processedKeys.has(key)) continue; // already attempted this run
    const rect = eq.parentElement?.getBoundingClientRect();
    if (!rect) continue;
    candidates.push({
      type: "equation",
      node: eq,
      text: match[0],
      key,
      top: rect.top + window.scrollY,
      left: rect.left + window.scrollX,
    });
  }

  for (const toggle of toggles) {
    const key = toggleKey(toggle);
    if (processedKeys.has(key)) continue;
    const rect = toggle.getBoundingClientRect();
    candidates.push({
      type: "toggle",
      element: toggle,
      key,
      top: rect.top + window.scrollY,
      left: rect.left + window.scrollX,
    });
  }

  candidates.sort((a, b) => a.top - b.top || a.left - b.left);
  return candidates[0] || null;
}

async function scanAndConvert(root, processedKeys) {
  // Hard backstop; real pages have far fewer items than this.
  const MAX_ITERATIONS = 500;
  let iterations = 0;

  while (iterations++ < MAX_ITERATIONS) {
    const next = findNextItem(root, processedKeys);
    if (!next) break;

    // Mark BEFORE acting. findNextItem only ever returns un-marked items, so
    // registering the key here guarantees the set grows every iteration and the
    // loop always terminates — regardless of whether the conversion succeeds or
    // Notion re-renders the block underneath us. This is the core freeze fix.
    processedKeys.add(next.key);

    if (next.type === "equation") {
      await convertSingleEquation(next.node, next.text);
    } else {
      await processFoldedToggleInPlace(next.element, processedKeys);
    }
  }

  if (iterations >= MAX_ITERATIONS) {
    console.warn(
      "Notion Math Converter: stopped after hitting the iteration limit."
    );
  }
}

async function processFoldedToggleInPlace(toggleEl, processedKeys) {
  if (!document.contains(toggleEl)) return;

  try {
    await expandToggle(toggleEl);
  } catch (err) {
    console.warn("Toggle expand failed, skipping:", err);
    return;
  }

  try {
    await scanAndConvert(toggleEl, processedKeys);
  } catch (err) {
    console.error("Equation conversion inside toggle failed:", err);
  }

  collapseToggle(toggleEl);
}

function removeStyleTag() {
  const styleTag = document.getElementById("notion-math-converter-hide-dialog");
  if (styleTag) styleTag.remove();
}

// Equation Conversion

// Each equation is attempted at most once per run (the caller registers its key
// before calling us), so early returns here simply skip an un-convertible item
// without any retry risk.
async function convertSingleEquation(node, equationText) {
  try {
    const startIndex = node.nodeValue.indexOf(equationText);
    if (startIndex === -1) {
      console.warn("Could not find equation text in node:", equationText);
      return;
    }

    const editableParent = findEditableParent(node);
    if (!editableParent) {
      console.warn("Could not find editable parent");
      return;
    }

    editableParent.click();
    await delay(TIMING.FOCUS);

    selectText(node, startIndex, equationText.length);
    await delay(TIMING.QUICK);

    const selection = window.getSelection();
    if (!selection.rangeCount || selection.toString() !== equationText) {
      console.warn("Selection failed or doesn't match equation text");
      return;
    }

    const isDisplayEquation =
      equationText.startsWith("$$") && equationText.endsWith("$$");
    const latexContent = isDisplayEquation
      ? equationText.slice(2, -2).trim()
      : equationText.slice(1, -1);

    // Skip empty equations like "$$ $$" or "$ $": converting them only creates
    // blank math blocks or triggers KaTeX errors.
    if (!latexContent.trim()) {
      console.warn("Skipping empty equation:", equationText);
      return;
    }

    if (isDisplayEquation) {
      await convertDisplayEquation(latexContent, editableParent);
    } else {
      await convertInlineEquation(latexContent);
    }
  } catch (err) {
    console.error("Equation conversion failed:", err);
  }
}

// Convert "$$...$$" into a native Notion block equation via the /math slash
// command. Every step is guarded so a failure can never corrupt the block:
//  - Replace the selection with "/math" (no separate delete that would drop the
//    original content if a later step fails).
//  - POLL for the equation editor to take focus instead of a fixed delay. Fixed
//    delays raced with Notion's async menu, so Enter often fired before the menu
//    existed and landed as a plain newline — the "/math left as text + line split
//    in two" bug. Polling absorbs that variable render time.
//  - If the editor never opens, recover the stray "/math" into an inline
//    "$$...$$" so the equation still renders and no "/math" litter is left.
async function convertDisplayEquation(latexContent, originBlock) {
  // insertText replaces the current selection, atomically removing the original
  // "$$...$$" and typing the slash command in one step.
  document.execCommand("insertText", false, "/math");
  await delay(TIMING.DIALOG);

  dispatchKeyEvent("Enter", { keyCode: 13 });

  const editor = await waitForEquationEditor(1500);
  if (editor) {
    insertTextIntoActiveElement(editor, latexContent);
    await delay(TIMING.DIALOG);
    finishEquationDialog();
    await delay(TIMING.POST_CONVERT);
    return;
  }

  // Editor never opened (timing / cursor position). Recover gracefully.
  console.warn("Equation editor did not open; recovering as inline equation.");
  await recoverToInline(originBlock, latexContent);
}

// Poll until an editable element INSIDE Notion's equation dialog takes focus.
// The equation editor lives in a div[role="dialog"] (the very dialog the injected
// CSS hides), so a focused editable there is an unambiguous signal — unlike
// "focus left the origin block", it can't be confused with a re-rendered text
// block (insertText triggers a re-render that invalidates the origin reference).
// Polling (not a fixed delay) is what fixes the intermittent /math failures.
async function waitForEquationEditor(timeout) {
  const start = performance.now();
  while (performance.now() - start < timeout) {
    const el = document.activeElement;
    if (el && isEditableElement(el) && el.closest('[role="dialog"]')) {
      return el;
    }
    await delay(30);
  }
  return null;
}

// Recover from a failed /math command: find the stray "/math" we typed (Enter
// may have split it into a sibling block) and replace it with an inline
// "$$...$$" so the equation still renders — never leaving "/math" text behind
// or losing the original LaTeX.
async function recoverToInline(originBlock, latexContent) {
  const MARKER = "/math";
  const scopes = [originBlock, document.body].filter(Boolean);

  for (const scope of scopes) {
    const walker = document.createTreeWalker(
      scope,
      NodeFilter.SHOW_TEXT,
      null,
      false
    );
    let node;
    while ((node = walker.nextNode())) {
      const idx = node.nodeValue.indexOf(MARKER);
      if (idx === -1) continue;

      const editable = findEditableParent(node);
      if (!editable) continue;

      editable.click();
      await delay(TIMING.FOCUS);
      selectText(node, idx, MARKER.length);
      await delay(TIMING.QUICK);

      const sel = window.getSelection();
      if (sel.toString() !== MARKER) return; // selection drifted — bail safely
      document.execCommand("insertText", false, `$$${latexContent}$$`);
      await delay(TIMING.POST_CONVERT);
      return;
    }
  }
}

// Close the equation editor: click Done if present, otherwise Escape (which also
// closes and saves). On a KaTeX error, Escape out without saving garbage.
function finishEquationDialog() {
  const hasError = document.querySelector('div[role="alert"]') !== null;
  if (hasError) {
    console.warn("KaTeX error detected, closing dialog");
    dispatchKeyEvent("Escape", { keyCode: 27 });
    return;
  }
  if (!clickDoneButton()) {
    dispatchKeyEvent("Escape", { keyCode: 27 });
  }
}

async function convertInlineEquation(latexContent) {
  const selection = window.getSelection();
  if (!selection.rangeCount || selection.isCollapsed) {
    console.warn("No text selected for inline equation");
    return;
  }

  // Don't delete first - directly replace the selection with the new text
  const fullEquationText = `$$${latexContent}$$`;
  document.execCommand("insertText", false, fullEquationText);

  await delay(TIMING.POST_CONVERT); // Wait for Notion to process the inline equation
}

function insertTextIntoActiveElement(element, text) {
  if (element.value !== undefined) {
    element.value = text;
    element.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    document.execCommand("insertText", false, text);
  }
}

// injects a style rule into the page's <head>.
function injectCSS(css) {
  // Drop any leftover tag first so an interrupted previous run can't stack
  // duplicates or leave dialogs permanently hidden. Fall back to <html> if
  // <head> isn't available yet.
  removeStyleTag();
  const style = document.createElement("style");
  style.type = "text/css";
  style.id = "notion-math-converter-hide-dialog";
  style.appendChild(document.createTextNode(css));
  (document.head || document.documentElement).appendChild(style);
}

// Toggle List Utilities

function findFoldedToggles(root) {
  const toggles = root.querySelectorAll(".notion-toggle-block");
  return Array.from(toggles).filter((toggle) => {
    const button = toggle.querySelector('div[role="button"]');
    return button && button.getAttribute("aria-expanded") === "false";
  });
}

function waitForContentRender(toggleEl, timeout) {
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.matches(".notion-selectable") || node.querySelector(".notion-selectable")) {
            observer.disconnect();
            clearTimeout(fallbackTimer);
            resolve();
            return;
          }
        }
      }
    });

    observer.observe(toggleEl, { childList: true, subtree: true });

    const fallbackTimer = setTimeout(() => {
      observer.disconnect();
      reject(new Error("Timeout waiting for toggle content to render"));
    }, timeout);

    // Check if content is already rendered (toggle was already open)
    if (toggleEl.querySelector(".notion-selectable")) {
      observer.disconnect();
      clearTimeout(fallbackTimer);
      resolve();
    }
  });
}

async function expandToggle(toggleEl) {
  const button = toggleEl.querySelector('div[role="button"]');
  if (!button) throw new Error("Toggle button not found");

  if (button.getAttribute("aria-expanded") === "true") return;

  button.click();
  await waitForContentRender(toggleEl, TIMING.TOGGLE_RENDER_TIMEOUT);
}

function collapseToggle(toggleEl) {
  const button = toggleEl.querySelector('div[role="button"]');
  if (!button) return;

  if (button.getAttribute("aria-expanded") === "false") return;

  button.click();
}

// Toggle Conversion — handled inline by processFoldedToggleInPlace and scanAndConvert above

// Helper Functions

function findEquations(root) {
  if (root === undefined) root = document.body;
  const textNodes = [];
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
    null,
    false
  );

  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeValue && EQUATION_REGEX.test(node.nodeValue)) {
      if (node.parentElement?.closest(".notion-code-block")) continue;
      textNodes.push(node);
    }
  }

  return textNodes;
}

function findEditableParent(node) {
  let parent = node.parentElement;
  while (
    parent &&
    parent.getAttribute("data-content-editable-leaf") !== "true"
  ) {
    parent = parent.parentElement;
  }
  if (parent?.closest(".notion-code-block")) return null;
  return parent;
}

function selectText(node, startIndex, length) {
  const range = document.createRange();
  range.setStart(node, startIndex);
  range.setEnd(node, startIndex + length);

  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}

function clickDoneButton() {
  const doneButton = Array.from(
    document.querySelectorAll('[role="button"]')
  ).find((btn) => btn.textContent.includes("Done"));

  if (doneButton) {
    doneButton.click();
    return true;
  }
  return false;
}

function isEditableElement(element) {
  return (
    element &&
    (element.isContentEditable ||
      element.tagName === "INPUT" ||
      element.tagName === "TEXTAREA")
  );
}

// Resolve the correct KeyboardEvent.code for a key. Control keys (Enter, Escape, etc.)
// have named codes; only single letters use "KeyX". The old code blindly built
// "Key<NAME>" (e.g. "KeyENTER"), an invalid value that strict key handlers in
// Notion may ignore, breaking /math confirmation and dialog dismissal.
function keyEventCode(key) {
  const NAMED = {
    Enter: "Enter",
    Escape: "Escape",
    Tab: "Tab",
    Backspace: "Backspace",
  };
  if (NAMED[key]) return NAMED[key];
  return key.length === 1 ? `Key${key.toUpperCase()}` : key;
}

function dispatchKeyEvent(key, options = {}) {
  const activeElement = document.activeElement;
  if (!activeElement) return;

  activeElement.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: key,
      code: options.code || keyEventCode(key),
      keyCode: options.keyCode || 0,
      which: options.keyCode || 0,
      ctrlKey: options.ctrlKey || false,
      shiftKey: options.shiftKey || false,
      bubbles: true,
      cancelable: true,
    })
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
