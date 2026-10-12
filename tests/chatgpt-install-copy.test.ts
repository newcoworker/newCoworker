/**
 * Customer install copy for the published ChatGPT plugin.
 *
 * The listing lives under Plugins (chatgpt.com/plugins). The dashboard card
 * and the public page must say that, and they must not send people through
 * developer mode or a pasted MCP URL. Claude still uses that pasted URL, so
 * its card copy stays.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import en from "../messages/en.json";
import es from "../messages/es.json";
import { mcpConnectorCardShowsEndpoint } from "@/lib/mcp/routes";

const DASH_STEP1 = "In ChatGPT, open Plugins, search for New Coworker, and install it.";
const DASH_STEP2 =
  "Click Connect. You will sign in with your New Coworker account and approve access once.";
const DASH_FOOTER =
  "Remove it anytime from Plugins in ChatGPT. Access follows your team role, so a staff login cannot manage automations through ChatGPT either.";

const PAGE_STEP1 =
  "In ChatGPT, open Plugins, search for New Coworker, and install it. A paid ChatGPT plan is required.";
const PAGE_STEP2 =
  "Click Connect, sign in with your New Coworker account, and approve access once.";
const PAGE_NOTE =
  "You sign in with the same New Coworker account you already use, so there is no key to create or store.";
const PAGE_REMOVE =
  "Remove it anytime from Plugins in ChatGPT. That revokes access immediately. Nothing in your New Coworker account is deleted by removing the app.";

const ES_DASH_STEP1 = "En ChatGPT, abre Plugins, busca New Coworker e instálala.";
const ES_DASH_FOOTER =
  "Puedes quitarla cuando quieras desde Plugins en ChatGPT. El acceso sigue tu rol de equipo, así que una cuenta de personal tampoco puede gestionar automatizaciones desde ChatGPT.";
const ES_PAGE_STEP1 =
  "En ChatGPT, abre Plugins, busca New Coworker e instálala. Se necesita un plan de pago de ChatGPT.";
const ES_PAGE_NOTE =
  "Inicias sesión con la misma cuenta de New Coworker que ya usas, así que no hay ninguna clave que crear ni guardar.";
const ES_PAGE_REMOVE =
  "Quítala cuando quieras desde Plugins en ChatGPT. Eso revoca el acceso de inmediato. Quitar la aplicación no borra nada de tu cuenta de New Coworker.";

describe("ChatGPT install copy", () => {
  it("tells the dashboard to install from Plugins and drops the developer-mode step", () => {
    const card = en.dashboard.integrationsMcp.chatgpt;
    expect(card.step1).toBe(DASH_STEP1);
    expect(card.step2).toBe(DASH_STEP2);
    expect(card.footer).toBe(DASH_FOOTER);
    expect(card).not.toHaveProperty("step3");
  });

  it("keeps the Claude card on the pasted URL", () => {
    const card = en.dashboard.integrationsMcp.claude;
    expect(card.step2).toContain("Paste the URL");
    expect(card.step3).toContain("Click Connect");
    expect(mcpConnectorCardShowsEndpoint("claude")).toBe(true);
    expect(mcpConnectorCardShowsEndpoint("chatgpt")).toBe(false);
  });

  it("tells the public page to open Plugins and drops the developer-mode fallback", () => {
    const page = en.marketing.chatgptPage;
    expect(page.step1).toBe(PAGE_STEP1);
    expect(page.step2).toBe(PAGE_STEP2);
    expect(page.addNote).toBe(PAGE_NOTE);
    expect(page.privacyRemove).toBe(PAGE_REMOVE);
    expect(page).not.toHaveProperty("step3");
    expect(page.addNote).not.toMatch(/directory|developer mode|fallback/i);
  });

  it("mirrors the same keys and the Plugins path in Spanish", () => {
    const enCard = en.dashboard.integrationsMcp.chatgpt;
    const esCard = es.dashboard.integrationsMcp.chatgpt;
    expect(Object.keys(esCard).sort()).toEqual(Object.keys(enCard).sort());
    expect(esCard.step1).toBe(ES_DASH_STEP1);
    expect(esCard.step2).toBe(
      "Haz clic en Conectar. Iniciarás sesión con tu cuenta de New Coworker y aprobarás el acceso una vez."
    );
    expect(esCard.footer).toBe(ES_DASH_FOOTER);
    expect(esCard).not.toHaveProperty("step3");

    const enPage = en.marketing.chatgptPage;
    const esPage = es.marketing.chatgptPage;
    expect(Object.keys(esPage).sort()).toEqual(Object.keys(enPage).sort());
    expect(esPage.step1).toBe(ES_PAGE_STEP1);
    expect(esPage.step2).toBe(
      "Haz clic en Conectar, inicia sesión con tu cuenta de New Coworker y aprueba el acceso una vez."
    );
    expect(esPage.addNote).toBe(ES_PAGE_NOTE);
    expect(esPage.privacyRemove).toBe(ES_PAGE_REMOVE);
    expect(esPage).not.toHaveProperty("step3");
  });

  it("says ChatGPT can ask the coworker to place a call", () => {
    const page = en.marketing.chatgptPage;
    expect(page.metaDescription).toContain("place a call");
    expect(page.heroSubtitle).toContain("place a call");
    expect(page.featureCallTitle).toBe("Place a call");
    expect(page.featureCallBody).toContain("does not hear the call");
    expect(page.access8).toContain("Standard plan");
    expect(page.access8).toContain("Settings, Notifications");
    expect(page.access8).toContain("confirm with you first");

    expect(en.marketing.integrationsPage.chatgpt.description).toContain("place a call");
    expect(en.dashboard.integrationsMcp.chatgpt.blurb).toContain("place a call");

    const esPage = es.marketing.chatgptPage;
    expect(esPage.metaDescription).toContain("pide una llamada");
    expect(esPage.heroSubtitle).toContain("haga una llamada");
    expect(esPage.featureCallTitle).toBe("Haz una llamada");
    expect(esPage.featureCallBody).toContain("no escucha la llamada");
    expect(esPage.access8).toContain("plan Standard");
    expect(esPage.access8).toContain("Configuración, Notificaciones");
    expect(es.marketing.integrationsPage.chatgpt.description).toContain("pedir una llamada");
    expect(es.dashboard.integrationsMcp.chatgpt.blurb).toContain("pedir una llamada");

    const source = readFileSync("src/app/(marketing)/integrations/chatgpt/page.tsx", "utf8");
    expect(source).toContain("CAPABILITY_COUNT = 8");
    expect(source).toContain('t("featureCallTitle")');
  });
});
