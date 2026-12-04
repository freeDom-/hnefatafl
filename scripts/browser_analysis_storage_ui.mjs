/** Production recovery presentation across the supported appearance and viewport matrix. */
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

const themes = ["classic-table", "kings-table", "iron-ash", "saga-hall"];
const viewports = [
  { id: "phone-portrait", width: 390, height: 844 },
  { id: "phone-landscape", width: 740, height: 360 },
  { id: "tablet", width: 820, height: 1180 },
  { id: "desktop", width: 1440, height: 900 },
  { id: "high-scale-phone", width: 320, height: 640, density: "large" },
  { id: "high-scale-4k", width: 3840, height: 2160, density: "large" },
];
const copy = {
  en: {
    title: "Offline analysis recovery",
    analyze: "Analyze this position",
    reconnect: /A network connection is available again/,
    next: "Next position",
    previous: "Previous position",
    locale: "en-GB",
  },
  de: {
    title: "Offline-Analyse wiederherstellen",
    analyze: "Diese Stellung analysieren",
    reconnect: /Netzwerkverbindung/,
    next: "Nächste Stellung",
    previous: "Vorherige Stellung",
    locale: "de-DE",
  },
};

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
          await page.setViewportSize({
            width: spec.width,
            height: spec.height,
          });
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
            { theme, language, density: spec.density },
          );
          const response = await page.goto(api.origin + "/games/" + game);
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
                density:
                  firstRoot.getAttribute("data-density") ??
                  firstRoot.getAttribute("data-ui-density"),
                width: innerWidth,
                scrollWidth: firstRoot.scrollWidth,
                board: rect(".board"),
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
                style.outlineStyle !== "none",
            };
          });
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
            const file = files[name];
            const path = join(api.output, file);
            await page.screenshot({
              path,
              type: "jpeg",
              quality: 87,
              fullPage: true,
              animations: "disabled",
              scale: "css",
            });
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
              row.presentation.language.startsWith(language) &&
              row.presentation.heading === label.title &&
              row.presentation.status.some(Boolean) &&
              row.presentation.expiration.includes(
                row.presentation.timestamp,
              ) &&
              row.presentation.board.width > 0 &&
              Math.abs(
                row.presentation.board.width - row.presentation.board.height,
              ) < 2 &&
              row.presentation.columns === 7 &&
              row.presentation.scrollWidth <= row.presentation.width + 1 &&
              row.keyboard.focused &&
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
  await api.context().setOffline(false);
  await api.deploy();
}
