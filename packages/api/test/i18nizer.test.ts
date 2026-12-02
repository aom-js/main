import { describe, it, expect } from "vitest";
import { I18nizer } from "@aom-js/api";

describe("I18nizer.localize: только целые коды", () => {
  const i18n = new I18nizer("ru", "x-locale", "locale", {
    ru: {
      GROUP_UNREACHABLE: "Группа недостижима",
      "AOM_API:ERROR_NOT_FOUND": "Не найдено",
      ERROR_NOT_FOUND: "Нет",
    },
  });
  // выражение для словаря из конструктора строит только addLocales* — так его вызывает и Server
  i18n.addLocalesMap("ru", {});

  it.each([
    ['{"code":"GROUP_UNREACHABLE"}', '{"code":"Группа недостижима"}'],
    ['{"flag":"MY_GROUP_UNREACHABLE_FLAG"}', '{"flag":"MY_GROUP_UNREACHABLE_FLAG"}'],
    ['{"v":"XGROUP_UNREACHABLE"}', '{"v":"XGROUP_UNREACHABLE"}'],
    ['{"v":"GROUP_UNREACHABLE2"}', '{"v":"GROUP_UNREACHABLE2"}'],
    ['{"v":"group_unreachable_GROUP_UNREACHABLE"}', '{"v":"group_unreachable_GROUP_UNREACHABLE"}'],
    ['{"m":"AOM_API:ERROR_NOT_FOUND"}', '{"m":"Не найдено"}'],
    ['{"m":"APP:ERROR_NOT_FOUND"}', '{"m":"APP:ERROR_NOT_FOUND"}'],
    ['{"m":"ERROR_NOT_FOUND"}', '{"m":"Нет"}'],
    [
      '{"m":"Ошибка: GROUP_UNREACHABLE, повторите"}',
      '{"m":"Ошибка: Группа недостижима, повторите"}',
    ],
    ["GROUP_UNREACHABLE", "Группа недостижима"],
    // двоеточие — часть кода, только если по другую сторону от него символ кода (как в `AOM_API:NAME`)
    ['{"m":"GROUP_UNREACHABLE: повторите"}', '{"m":"Группа недостижима: повторите"}'],
    ['{"m":"Ошибка:GROUP_UNREACHABLE"}', '{"m":"Ошибка:Группа недостижима"}'],
    ['{"m":"GROUP_UNREACHABLE:42"}', '{"m":"GROUP_UNREACHABLE:42"}'],
    ['{"m":"x:GROUP_UNREACHABLE"}', '{"m":"x:GROUP_UNREACHABLE"}'],
    // кавычки внутри строки (`\"`) и нелатинские буквы рядом с кодом перевода не блокируют
    ['{"m":"код \\"GROUP_UNREACHABLE\\""}', '{"m":"код \\"Группа недостижима\\""}'],
    ['{"m":"приветGROUP_UNREACHABLE"}', '{"m":"приветГруппа недостижима"}'],
    // после `\\` перевод есть, после `\t` и `\uXXXX` — нет (перед кодом буква или цифра)
    ['{"m":"a\\\\GROUP_UNREACHABLE"}', '{"m":"a\\\\Группа недостижима"}'],
    ['{"m":"a\\tGROUP_UNREACHABLE"}', '{"m":"a\\tGROUP_UNREACHABLE"}'],
    ['{"m":"a\\u0001GROUP_UNREACHABLE"}', '{"m":"a\\u0001GROUP_UNREACHABLE"}'],
    // после сериализации перед кодом стоит буква `n` из `\n` — код не целый, остаётся как есть
    ['{"m":"a\\nGROUP_UNREACHABLE"}', '{"m":"a\\nGROUP_UNREACHABLE"}'],
    [
      '{"a":"GROUP_UNREACHABLE","b":"GROUP_UNREACHABLE"}',
      '{"a":"Группа недостижима","b":"Группа недостижима"}',
    ],
    ['{"text":"без кодов"}', '{"text":"без кодов"}'],
    ["", ""],
  ])("%s → %s", (input, expected) => {
    expect(i18n.localize(input, "ru")).toBe(expected);
  });

  it("неизвестная локаль — текст как есть", () => {
    expect(i18n.localize('{"code":"GROUP_UNREACHABLE"}', "de")).toBe(
      '{"code":"GROUP_UNREACHABLE"}',
    );
  });
});
