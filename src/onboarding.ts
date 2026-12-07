// First-run onboarding for the popup / side panel, in two parts:
//
//   1. A welcome screen with the accessibility settings (text size, high
//      contrast, reduced motion) — shown BEFORE anything else, so the rest
//      of the window, tour included, is already comfortable to read.
//   2. A short tour: a card docked at the bottom of the window walks
//      through the real controls one at a time, outlining each in turn.
//
// Shown automatically the first time the window is opened after a fresh
// install (background.ts marks existing users as done on update), and again
// on demand from Settings → Accessibility → "Show the intro tour again".
// Closing the popup midway doesn't count as finishing; it starts over next
// time it is opened.
//
// Everything is built here rather than in popup.html/sidepanel.html so the
// two files don't each carry a copy of the markup.

import { applyA11y, applyI18n, t, SettingsStore, type Lang, type Settings, type StringKey, type TextSizePref } from "./i18n.js";

type UiTab = "video" | "screenshot" | "settings";

export interface OnboardingHost {
  getLang(): Lang;
  // Switches the visible section WITHOUT saving it as the last-used one.
  activateTab(tab: UiTab): void;
}

const DONE_KEY = "onboardingDone";

// ---------- Accessibility controls ----------
//
// The same three controls exist twice — in Settings, and (a clone) on the
// welcome screen. Each is marked data-a11y="textSize|highContrast|
// reduceMotion"; this keeps every copy in step with the stored setting.

export function syncA11yControls(settings: Settings): void {
  document.querySelectorAll<HTMLElement>("[data-a11y]").forEach((control) => {
    switch (control.dataset.a11y) {
      case "textSize":
        (control as HTMLSelectElement).value = settings.a11yTextSize;
        break;
      case "highContrast":
        (control as HTMLInputElement).checked = settings.a11yHighContrast;
        break;
      case "reduceMotion":
        (control as HTMLInputElement).checked = settings.a11yReduceMotion;
        break;
    }
  });
}

export function wireA11yControls(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>("[data-a11y]").forEach((control) => {
    control.addEventListener("change", async () => {
      switch (control.dataset.a11y) {
        case "textSize":
          await SettingsStore.set({ a11yTextSize: (control as HTMLSelectElement).value as TextSizePref });
          break;
        case "highContrast":
          await SettingsStore.set({ a11yHighContrast: (control as HTMLInputElement).checked });
          break;
        case "reduceMotion":
          await SettingsStore.set({ a11yReduceMotion: (control as HTMLInputElement).checked });
          break;
      }
      const settings = await SettingsStore.get();
      applyA11y(settings);
      syncA11yControls(settings);
    });
  });
}

// ---------- Onboarding ----------

interface TourStep {
  target: string; // CSS selector of the control being explained
  tab: UiTab; // section that has to be visible for it
  title: StringKey;
  text: StringKey;
}

const TOUR_STEPS: TourStep[] = [
  { target: ".tabs", tab: "video", title: "tourTabsTitle", text: "tourTabsText" },
  { target: "#videoModeButtons", tab: "video", title: "tourModesTitle", text: "tourModesText" },
  { target: "#videoAudioRow", tab: "video", title: "tourAudioTitle", text: "tourAudioText" },
  { target: "#btnOpenSidePanel", tab: "video", title: "tourPanelTitle", text: "tourPanelText" },
  { target: "#panel-screenshot", tab: "screenshot", title: "tourShotsTitle", text: "tourShotsText" },
  { target: "#a11yBlock", tab: "settings", title: "tourSettingsTitle", text: "tourSettingsText" },
];

let active = false;

function appRoot(): HTMLElement {
  return document.querySelector(".app") as HTMLElement;
}

// The real UI stays visible during the tour (it is what's being shown) but
// must not react: a stray click on "Record this tab" would start a
// recording and close the popup mid-explanation.
function setRealUiInert(inert: boolean): void {
  appRoot()
    .querySelectorAll<HTMLElement>(":scope > .app-header, :scope > .tabs, :scope > .panel")
    .forEach((section) => {
      section.inert = inert;
    });
}

async function finish(host: OnboardingHost, cleanup: () => void): Promise<void> {
  cleanup();
  active = false;
  await chrome.storage.local.set({ [DONE_KEY]: true });
  host.activateTab("video");
  (document.querySelector(".tab-btn.active") as HTMLElement | null)?.focus();
}

function button(label: StringKey, lang: Lang, className: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.setAttribute("data-i18n", label);
  btn.textContent = t(label, lang);
  return btn;
}

function showWelcome(host: OnboardingHost): void {
  const lang = host.getLang();
  const app = appRoot();

  const section = document.createElement("section");
  section.className = "onboarding";
  section.setAttribute("role", "dialog");
  section.setAttribute("aria-modal", "true");
  section.setAttribute("aria-labelledby", "obTitle");

  const title = document.createElement("h2");
  title.id = "obTitle";
  title.className = "ob-title";
  title.setAttribute("data-i18n", "obWelcomeTitle");

  const text = document.createElement("p");
  text.className = "ob-text";
  text.setAttribute("data-i18n", "obWelcomeText");

  // The very same controls as in Settings, cloned so they look and behave
  // identically; wireA11yControls()/syncA11yControls() keep both in step.
  const controls = document.createElement("div");
  controls.className = "ob-controls";
  const source = document.getElementById("a11yControls");
  if (source) {
    const clone = source.cloneNode(true) as HTMLElement;
    clone.removeAttribute("id");
    controls.appendChild(clone);
  }

  const buttons = document.createElement("div");
  buttons.className = "ob-btns";
  const skipBtn = button("obSkip", lang, "action-btn ob-btn");
  const nextBtn = button("obNext", lang, "action-btn primary ob-btn");
  buttons.append(skipBtn, nextBtn);

  section.append(title, text, controls, buttons);
  applyI18n(section, lang);
  app.classList.add("is-onboarding");
  app.querySelector(".app-header")?.after(section);
  wireA11yControls(controls);
  SettingsStore.get().then(syncA11yControls);

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      finish(host, cleanup);
    }
  };
  const cleanup = (): void => {
    document.removeEventListener("keydown", onKey, true);
    section.remove();
    app.classList.remove("is-onboarding");
  };
  document.addEventListener("keydown", onKey, true);
  skipBtn.addEventListener("click", () => finish(host, cleanup));
  nextBtn.addEventListener("click", () => {
    cleanup();
    startTour(host);
  });
  nextBtn.focus();
}

function startTour(host: OnboardingHost): void {
  const lang = host.getLang();
  const app = appRoot();
  // Steps whose control isn't there are left out: the side-panel button
  // doesn't exist inside the side panel itself, for instance.
  const steps = TOUR_STEPS.filter((step) => {
    const target = document.querySelector<HTMLElement>(step.target);
    return !!target && !target.hidden;
  });
  if (steps.length === 0) {
    finish(host, () => {});
    return;
  }

  const card = document.createElement("div");
  card.className = "tour-card";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-labelledby", "tourTitle");
  card.setAttribute("aria-describedby", "tourText");

  const counter = document.createElement("div");
  counter.className = "tour-step";
  // Announced when the step changes, so a screen reader reads the new title
  // and text even though focus stays on the Next button.
  const live = document.createElement("div");
  live.setAttribute("aria-live", "polite");
  const title = document.createElement("h2");
  title.id = "tourTitle";
  title.className = "tour-title";
  const text = document.createElement("p");
  text.id = "tourText";
  text.className = "tour-text";
  live.append(title, text);

  const buttons = document.createElement("div");
  buttons.className = "ob-btns";
  const skipBtn = button("obSkip", lang, "action-btn ob-btn tour-skip");
  const backBtn = button("obBack", lang, "action-btn ob-btn");
  const nextBtn = button("obNext", lang, "action-btn primary ob-btn");
  buttons.append(skipBtn, backBtn, nextBtn);
  card.append(counter, live, buttons);

  let index = 0;
  let currentTarget: HTMLElement | null = null;

  const show = (): void => {
    const step = steps[index];
    host.activateTab(step.tab);
    currentTarget?.classList.remove("tour-target");
    currentTarget = document.querySelector<HTMLElement>(step.target);
    currentTarget?.classList.add("tour-target");
    currentTarget?.scrollIntoView({ block: "nearest" });
    counter.textContent = `${index + 1} / ${steps.length}`;
    title.textContent = t(step.title, lang);
    text.textContent = t(step.text, lang);
    backBtn.hidden = index === 0;
    const last = index === steps.length - 1;
    nextBtn.textContent = t(last ? "obDone" : "obNext", lang);
    skipBtn.hidden = last;
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      finish(host, cleanup);
    }
  };
  const cleanup = (): void => {
    document.removeEventListener("keydown", onKey, true);
    currentTarget?.classList.remove("tour-target");
    card.remove();
    app.classList.remove("is-touring");
    setRealUiInert(false);
  };

  document.addEventListener("keydown", onKey, true);
  skipBtn.addEventListener("click", () => finish(host, cleanup));
  backBtn.addEventListener("click", () => {
    if (index > 0) index--;
    show();
    (index === 0 ? nextBtn : backBtn).focus();
  });
  nextBtn.addEventListener("click", () => {
    if (index === steps.length - 1) {
      finish(host, cleanup);
      return;
    }
    index++;
    show();
  });

  app.classList.add("is-touring");
  setRealUiInert(true);
  app.appendChild(card);
  show();
  nextBtn.focus();
}

// `force` is the "show it again" button; without it this only does
// something for someone who hasn't been through (or skipped) it yet.
export async function maybeStartOnboarding(host: OnboardingHost, force = false): Promise<void> {
  if (active) return;
  if (!force) {
    const stored = await chrome.storage.local.get<Record<string, boolean>>([DONE_KEY]);
    if (stored[DONE_KEY]) return;
  }
  active = true;
  showWelcome(host);
}
