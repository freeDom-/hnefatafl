/** Production recovery presentation across the supported appearance and viewport matrix. */
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { captureDocumentationScreenshot } from "../frontend/tests/documentation-screenshot.mjs";
import { setReadFault } from "./browser_analysis_policy_resilience.mjs";

const themes = ["classic-table", "kings-table", "iron-ash", "saga-hall"];
const viewports = [
  { id: "phone-portrait", width: 390, height: 844 },
  { id: "phone-landscape", width: 740, height: 360 },
  { id: "tablet", width: 820, height: 1180 },
  { id: "desktop", width: 1440, height: 900 },
  {
    id: "high-scale-phone",
    width: 320,
    height: 640,
    density: "large",
    scale: 1.35,
  },
  {
    id: "high-scale-4k",
    width: 3840,
    height: 2160,
    density: "large",
    scale: 1.6,
  },
];
const copy = {
  en: {
    title: "Offline analysis recovery",
    analyze: "Analyze this position",
    reconnect: /A network connection is available again/,
    next: "Next position",
    previous: "Previous position",
    locale: "en-GB",
    restored: /restored one previously prepared analysis position/,
  },
  de: {
    title: "Offline-Analyse wiederherstellen",
    analyze: "Diese Stellung analysieren",
    reconnect: /Netzwerkverbindung/,
    next: "Nächste Stellung",
    previous: "Vorherige Stellung",
    locale: "de-DE",
    restored: /vorbereitete Analyse-Stellung/,
  },
};

async function configureView(page, theme, language, spec) {
  await page.setViewportSize({ width: spec.width, height: spec.height });
  await page.addInitScript(
    ({ theme, language, density }) => {
      localStorage.setItem("hnefatafl-language", language);
      localStorage.setItem(
        "hnefatafl-appearance",
        JSON.stringify({
          version: 2,
          uiTheme: theme,
          tokens: "wood",
          board: "walnut",
          density,
        }),
      );
    },
    { theme, language, density: spec.density ?? "default" },
  );
}

const recoveryBoard = (page) => page.locator(".analysis-recovery-board");
const analyze = (page) => page.getByRole("button", { name: copy.en.analyze });
const ended = (page) =>
  page
    .getByRole("alert")
    .filter({ hasText: /Offline analysis authorization has ended/ });

async function verifyRecoveryStates(evidence, api, game, grant) {
  const route = api.origin + "/games/" + game;
  const run = async (name, state, task) => {
    let page;
    try {
      page = await api.context().newPage();
      await configureView(page, "iron-ash", "en", viewports[0]);
      const observed = await task(page);
      state[name] = observed;
      api.check(name, observed.ok);
    } catch (error) {
      state[name] = { error: String(error.stack ?? error) };
      api.check(name, false);
    } finally {
      await page?.close();
    }
  };
  const states = (evidence.states = {});
  await run(
    "Pending authorization announces progress and withholds the replay",
    states,
    async (page) => {
      await page.addInitScript((grantKey) => {
        const get = IDBObjectStore.prototype.get;
        const content = Object.getOwnPropertyDescriptor(
          IDBRequest.prototype,
          "onsuccess",
        );
        const callbacks = [];
        let released = false;
        globalThis.__heldGrantVerifications = 0;
        globalThis.__releaseGrantVerification = () => {
          released = true;
          IDBObjectStore.prototype.get = get;
          for (const complete of callbacks.splice(0)) complete();
        };
        IDBObjectStore.prototype.get = function (key) {
          const request = get.call(this, key);
          if (this.name === "grants" && key === grantKey) {
            Object.defineProperty(request, "onsuccess", {
              set(callback) {
                content.set.call(this, (event) => {
                  if (released) {
                    callback.call(request, event);
                    return;
                  }
                  callbacks.push(() => callback.call(request, event));
                  globalThis.__heldGrantVerifications++;
                });
              },
            });
          }
          return request;
        };
      }, grant.key);
      await page.goto(route);
      const announcement = page
        .getByRole("status")
        .filter({ hasText: /Checking offline authorization/ });
      await announcement.waitFor({ timeout: 12_000 });
      await page.waitForFunction(() => globalThis.__heldGrantVerifications > 0);
      const text = await announcement.innerText();
      const hidden =
        (await recoveryBoard(page).count()) === 0 &&
        (await analyze(page).count()) === 0;
      await page.evaluate(() => globalThis.__releaseGrantVerification());
      await recoveryBoard(page).waitFor({ timeout: 12_000 });
      return { ok: hidden, hidden, text, restoredAfterRelease: true };
    },
  );

  await run(
    "Cancellation settles the held local result and leaves the board read-only",
    states,
    async (page) => {
      await page.goto(route);
      await recoveryBoard(page).waitFor();
      const readBoard = () =>
        recoveryBoard(page)
          .getByRole("gridcell")
          .evaluateAll((cells) =>
            cells.map((cell) => cell.getAttribute("aria-label")),
          );
      const before = await readBoard();
      await page.evaluate(() => {
        globalThis.__analysisProbeHoldResult = true;
      });
      await analyze(page).click();
      await page.waitForFunction(() =>
        globalThis.__analysisProbeEvents.some(
          ({ type }) => type === "heldResult",
        ),
      );
      const progress = await page
        .locator(".agent-analysis")
        .getByRole("status")
        .innerText();
      await page.getByRole("button", { name: "Cancel analysis" }).click();
      await page.evaluate(() => {
        globalThis.__analysisProbeHoldResult = false;
        globalThis.__analysisProbeReleaseResults();
      });
      await page.waitForFunction(
        () =>
          document
            .querySelector(".agent-analysis")
            ?.getAttribute("aria-busy") === "false",
      );
      const noEstimate = (await page.locator(".agent-estimate").count()) === 0;
      const boardPreserved =
        JSON.stringify(await readBoard()) === JSON.stringify(before);
      const canRetry = await analyze(page).isEnabled();
      const releasedResult = await page.evaluate(() =>
        globalThis.__analysisProbeEvents.some(
          ({ type }) => type === "releasedResult",
        ),
      );
      return {
        ok: noEstimate && boardPreserved && canRetry && releasedResult,
        progress,
        noEstimate,
        boardPreserved,
        canRetry,
        releasedResult,
      };
    },
  );

  await run(
    "Signed expiry announces the ended authorization and hides the replay",
    states,
    async (page) => {
      await page.goto(route);
      await recoveryBoard(page).waitFor();
      await page.evaluate((expiry) => {
        Date.now = () => (expiry + 1) * 1000;
        window.dispatchEvent(new Event("focus"));
      }, grant.expiresAt);
      await ended(page).waitFor();
      return {
        ok:
          (await recoveryBoard(page).count()) === 0 &&
          (await analyze(page).count()) === 0,
        expiry: grant.expiresAt,
        announcement: await ended(page).innerText(),
      };
    },
  );

  await run(
    "Genuine logout revokes the recovered replay and announces it",
    states,
    async (page) => {
      await page.goto(route);
      await recoveryBoard(page).waitFor();
      let online;
      try {
        await api.deploy();
        await api.context().setOffline(false);
        online = await api.openGame(null);
        const response = online.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/api/auth/logout" &&
            response.request().method() === "POST",
        );
        await online.getByRole("button", { name: /Account menu for/ }).click();
        await online.getByRole("menuitem", { name: "Log out" }).click();
        const status = (await response).status();
        await page.bringToFront();
        await ended(page).waitFor();
        return {
          ok:
            status === 200 &&
            (await recoveryBoard(page).count()) === 0 &&
            (await analyze(page).count()) === 0,
          status,
          announcement: await ended(page).innerText(),
        };
      } finally {
        await online?.close();
        await api.context().setOffline(false);
        await api.login();
      }
    },
  );
}

async function verifyArenaHeader(evidence, api) {
  const liveContext = api.context();
  const headerContext = await liveContext.browser().newContext({
    storageState: await liveContext.storageState(),
    serviceWorkers: "block",
  });
  try {
    for (const spec of [viewports[0], viewports[3], viewports[5]]) {
      const page = await headerContext.newPage();
      const row = { viewport: spec.id };
      evidence.push(row);
      let releaseChunk;
      try {
        await configureView(page, "saga-hall", "en", spec);
        const desktop = spec.width >= 1024;
        const header = desktop ? ".arena-topbar" : ".site-header";
        const measure = () =>
          page.evaluate((header) => {
            const rect = (selector) =>
              document
                .querySelector(selector)
                ?.getBoundingClientRect()
                .toJSON();
            return {
              width: innerWidth,
              scrollWidth: document.documentElement.scrollWidth,
              header: rect(header),
              main: rect("main"),
              rail: rect(".arena-sidebar"),
              controls: rect(".arena-topbar-controls"),
              brand: rect(".arena-topbar-brand"),
              oppositeHeader: Boolean(
                document.querySelector(
                  header === ".arena-topbar" ? ".site-header" : ".arena-topbar",
                ),
              ),
            };
          }, header);
        if (desktop) {
          const held = new Promise((release) => {
            releaseChunk = release;
          });
          await page.route(
            (url) =>
              url.origin === api.origin &&
              /^\/assets\/ArenaTopBar-.+\.js$/.test(url.pathname),
            async (route) => {
              row.heldChunk = new URL(route.request().url()).pathname;
              await held;
              await route.continue().catch(() => undefined);
            },
          );
        }
        await page.goto(api.origin + "/dashboard", {
          waitUntil: "domcontentloaded",
        });
        if (releaseChunk) {
          await page
            .locator(header + '[aria-hidden="true"]')
            .waitFor({ timeout: 12_000 });
          row.placeholderGeometry = await measure();
          releaseChunk();
        }
        await page.locator(header + " .account-trigger").waitFor();
        row.geometry = await measure();
        const geometry = row.geometry;
        const box = geometry.header;
        const placeholder = row.placeholderGeometry?.header;
        api.check(
          spec.id +
            " keeps the loaded Arena controls within the responsive header",
          geometry.scrollWidth <= geometry.width + 1 &&
            !geometry.oppositeHeader &&
            box.left >= -1 &&
            box.right <= geometry.width + 1 &&
            box.height >= 36 &&
            geometry.main.top >= box.bottom - 1 &&
            (!releaseChunk ||
              (row.heldChunk &&
                placeholder &&
                Math.abs(placeholder.height - box.height) <= 1 &&
                Math.abs(placeholder.left - box.left) <= 1 &&
                Math.abs(placeholder.bottom - box.bottom) <= 1)) &&
            (!desktop ||
              (box.left >= geometry.rail.right - 1 &&
                geometry.main.left >= geometry.rail.right - 1 &&
                geometry.brand.right <= geometry.controls.left + 1 &&
                geometry.controls.right <= box.right + 1 &&
                geometry.controls.top >= box.top - 1 &&
                geometry.controls.bottom <= box.bottom + 1)),
        );
      } catch (error) {
        row.error = String(error.stack ?? error);
        api.check(spec.id + " loads the responsive Arena header", false);
      } finally {
        releaseChunk?.();
        await page.close();
      }
    }
  } finally {
    await headerContext.close();
  }
}

async function verifyStorageUnavailable(evidence, api) {
  const id = await api.createGame();
  const page = await api.openGame(id);
  const worker = await api.ensureController(page);
  try {
    await setReadFault(page, true);
    await setReadFault(worker, true);
    await api.observeServers(evidence, async () => {
      await api.selectAnalytics(page);
      evidence.online = await api.estimate(page);
      evidence.rejected = await setReadFault(page, false);
      const eligible = (await api.readGrants(page)).some(
        (row) => row.grant.payload.game_id === id,
      );
      evidence.grantPersisted = eligible;
    });
  } finally {
    await setReadFault(worker, false);
    await setReadFault(page, false);
    await page.close();
  }
  evidence.cold = await api.offlineGame(id);
  api.check(
    "Unavailable policy storage still shows a verified online estimate and withholds cold recovery",
    evidence.rejected.rejected > 0 &&
      /Analysis completed on this device/.test(evidence.online) &&
      !evidence.grantPersisted &&
      evidence.cold.originUnreachable &&
      !evidence.cold.recoveredBoard &&
      !evidence.cold.estimate &&
      api.noOptionalServer(evidence),
  );
}

export async function inspectProductionRecoveryUI(evidence, api) {
  assert(api.output, "Supply a screenshot directory with --ui-output");
  await mkdir(api.output, { recursive: true });
  const game = await api.createGame();
  const prepared = await api.prepareGame(game);
  const grant = (await api.readGrants(prepared)).find(
    (item) => item.grant.payload.game_id === game,
  );
  assert(
    grant,
    "Production recovery screenshots require a real applicable grant",
  );
  const expiry = grant.expiresAt;
  await prepared.close();
  await api.stop();
  await api.launch(true);
  evidence.variants = [];
  evidence.screenshots = [];
  const files = {
    "classic-table-en-desktop": "offline-recovery-classic-desktop.jpg",
    "kings-table-de-phone-portrait": "offline-recovery-kings-mobile-de.jpg",
    "iron-ash-en-phone-landscape": "offline-recovery-iron-landscape.jpg",
    "saga-hall-de-high-scale-4k": "offline-recovery-saga-4k-de.jpg",
  };
  for (const theme of themes) {
    for (const language of Object.keys(copy)) {
      for (const spec of viewports) {
        const name = [theme, language, spec.id].join("-");
        const row = { name, theme, language, viewport: spec };
        evidence.variants.push(row);
        const page = await api.context().newPage();
        try {
          await configureView(page, theme, language, spec);
          // Exercise the real review URL with the origin stopped, including
          // shell delivery and a fresh search on the recovered position.
          row.path = name === "classic-table-en-desktop"
            ? "/archive?review=account-single-player&selected=" + game
            : "/games/" + game;
          const response = await page.goto(api.origin + row.path);
          await page
            .locator(".analysis-recovery-board")
            .waitFor({ timeout: 15_000 });
          const label = copy[language];
          const main = page.locator("main.analysis-recovery");
          const cells = main.getByRole("gridcell");
          row.presentation = await main.evaluate(
            (element, { expiry, locale }) => {
              const rect = (selector) => {
                const { x, y, width, height } = element
                  .querySelector(selector)
                  .getBoundingClientRect();
                return { x, y, width, height };
              };
              const firstRoot = document.documentElement;
              return {
                timestamp: new Intl.DateTimeFormat(locale, {
                  dateStyle: "medium",
                  timeStyle: "short",
                }).format(new Date(expiry * 1000)),
                expiration:
                  element.querySelector(".analysis-note")?.textContent ?? "",
                heading: element.querySelector("h1")?.textContent ?? "",
                theme: firstRoot.dataset.uiTheme,
                language: firstRoot.lang,
                density: firstRoot.dataset.density,
                scale: Number(
                  getComputedStyle(firstRoot).getPropertyValue("--density"),
                ),
                width: innerWidth,
                scrollWidth: firstRoot.scrollWidth,
                board: rect(".board"),
                boardFrame: rect(".analysis-recovery-board"),
                columns: getComputedStyle(
                  element.querySelector(".board"),
                ).gridTemplateColumns.split(" ").length,
                status: Array.from(
                  element.querySelectorAll('[role="status"]'),
                  (part) => part.textContent,
                ),
              };
            },
            { expiry, locale: label.locale },
          );
          row.offlineHeader =
            response.headers()["x-hnefatafl-offline-recovery"];
          await cells.first().focus();
          await page.keyboard.press("ArrowRight");
          row.keyboard = await cells.nth(1).evaluate((element) => {
            const style = getComputedStyle(element);
            return {
              focused: element === document.activeElement,
              selected: element.getAttribute("aria-selected"),
              readOnly: element.getAttribute("aria-disabled"),
              visibleFocus:
                element.matches(":focus-visible") &&
                style.outlineStyle !== "none" &&
                parseFloat(style.outlineWidth) > 0,
            };
          });
          const beforeInput = await cells.evaluateAll((elements) =>
            elements.map((element) => element.getAttribute("aria-label")),
          );
          await page.keyboard.press("Enter");
          await page.keyboard.press("Space");
          row.keyboard.cellCount = beforeInput.length;
          row.keyboard.inputPreservedBoard = await cells.evaluateAll(
            (elements, labels) =>
              elements.length === labels.length &&
              elements.every(
                (element, index) =>
                  element.getAttribute("aria-label") === labels[index] &&
                  element.getAttribute("aria-disabled") === "true" &&
                  element.getAttribute("aria-selected") === "false",
              ),
            beforeInput,
          );
          row.estimate = null;
          if (files[name]) {
            const next = main.getByRole("button", { name: label.next });
            const previous = main.getByRole("button", { name: label.previous });
            const move = (await next.isEnabled()) ? next : previous;
            await move.focus();
            await page.keyboard.press("Enter");
            const analyze = main.getByRole("button", { name: label.analyze });
            await analyze.focus();
            await page.keyboard.press("Enter");
            const result = main.locator(".agent-estimate").first();
            await result.waitFor({ timeout: 45_000 });
            row.estimate = await main.locator(".agent-analysis").innerText();
            api.check(
              name + " shows the estimate and both suggested squares",
              (await main.getByRole("meter").isVisible()) &&
                (await main.locator(".hint-source").isVisible()) &&
                (await main.locator(".hint-target").isVisible()),
            );
            const file = files[name];
            const path = join(api.output, file);
            await captureDocumentationScreenshot(page, path, true);
            evidence.screenshots.push({
              file,
              theme,
              language,
              viewport: spec.id,
              sha256: createHash("sha256")
                .update(await readFile(path))
                .digest("hex"),
            });
            await api.deploy();
            await api.context().setOffline(false);
            const announce = main
              .getByRole("alert")
              .filter({ hasText: label.reconnect });
            await announce.waitFor();
            row.reconnectedAnnouncement = await announce.textContent();
            await api.context().setOffline(true);
          }
          api.check(
            name +
              " presents the localized recovery with a visible, keyboard-operated board",
            row.offlineHeader === "1" &&
              row.presentation.theme === theme &&
              row.presentation.language === language &&
              row.presentation.density === (spec.density ?? "default") &&
              row.presentation.scale === (spec.scale ?? 1) &&
              row.presentation.heading === label.title &&
              row.presentation.status.some((text) =>
                label.restored.test(text),
              ) &&
              row.presentation.expiration.includes(
                row.presentation.timestamp,
              ) &&
              row.presentation.board.width >=
                row.presentation.boardFrame.width * 0.85 &&
              row.presentation.board.width <=
                row.presentation.boardFrame.width + 1 &&
              row.presentation.board.x >= -1 &&
              row.presentation.board.x + row.presentation.board.width <=
                spec.width + 1 &&
              Math.abs(
                row.presentation.board.width - row.presentation.board.height,
              ) < 2 &&
              row.presentation.columns === 7 &&
              row.presentation.width === spec.width &&
              row.presentation.scrollWidth <= row.presentation.width + 1 &&
              row.keyboard.focused &&
              row.keyboard.visibleFocus &&
              row.keyboard.cellCount === 49 &&
              row.keyboard.inputPreservedBoard &&
              row.keyboard.selected === "false" &&
              row.keyboard.readOnly === "true",
          );
        } catch (error) {
          row.error = String(error.stack ?? error);
          api.check(name + " completes production recovery", false);
        } finally {
          await page.close();
          await api.context().setOffline(true);
          await api.stop();
        }
      }
    }
  }
  api.check(
    "Documentation screenshots capture English and German keyboard navigation and reconnect announcements",
    evidence.screenshots.length === Object.keys(files).length &&
      evidence.variants.filter((row) => row.reconnectedAnnouncement).length ===
        Object.keys(files).length,
  );
  await verifyRecoveryStates(evidence, api, game, grant);
  await api.context().setOffline(false);
  await api.deploy();
  await verifyArenaHeader((evidence.arenaHeader = []), api);
  try {
    await verifyStorageUnavailable((evidence.storageUnavailable = {}), api);
  } catch (error) {
    evidence.storageUnavailable.error = String(error.stack ?? error);
    api.check(
      "Production presentation under unavailable policy storage",
      false,
    );
  }
}
