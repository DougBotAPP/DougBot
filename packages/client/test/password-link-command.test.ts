import { expect, test } from "bun:test";
import { passwordLinkCommand } from "../src/lib/text";

test("the command that makes a new-password link on the server, safe to paste for any address", () => {
  expect(passwordLinkCommand(" ana@example.com ")).toBe(
    "docker compose run --rm dougbot password-link ana@example.com",
  );
  expect(passwordLinkCommand("o'neil@example.com")).toBe(
    "docker compose run --rm dougbot password-link 'o'\\''neil@example.com'",
  );
  expect(passwordLinkCommand("a;rm@x.com")).toBe("docker compose run --rm dougbot password-link 'a;rm@x.com'");
  expect(passwordLinkCommand("")).toBe("docker compose run --rm dougbot password-link <email>");
});
