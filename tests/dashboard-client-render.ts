/**
 * Mount a client component under the vitest happy-dom environment.
 * The dashboard has no testing-library dependency; these helpers are the
 * small set the social-post reschedule tests need.
 */
import { act, createElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl";

type IntlProviderProps = {
  locale: string;
  messages: AbstractIntlMessages;
  children?: ReactNode;
};

/** next-intl's props type requires `children` on the props object, which the children-prop lint rejects. */
export function withIntl(
  locale: string,
  messages: AbstractIntlMessages,
  child: ReactNode
): ReactElement {
  const Provider = NextIntlClientProvider as (props: IntlProviderProps) => ReactElement | null;
  return createElement(Provider, { locale, messages }, child);
}

export async function mount(node: ReactElement): Promise<Root> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  await settle();
  return root;
}

export async function settle(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

export async function unmount(root: Root): Promise<void> {
  await act(async () => {
    root.unmount();
  });
  document.body.replaceChildren();
}

export async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
}

export async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) throw new Error("HTMLInputElement value setter missing");
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

export async function submitForm(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

/** Focus an input the way a real user does, so onFocus handlers run. */
export async function focusInput(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.focus();
  });
  await settle();
}

/**
 * Blur an input the way a real user does when they click elsewhere (for
 * example the Save button): in a real browser the mousedown moves focus and
 * the input's onBlur fires before the click handler. happy-dom's click does
 * not move focus, so tests that type and then save must blur explicitly.
 */
export async function blurInput(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.blur();
  });
  await settle();
}
