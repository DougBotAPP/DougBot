import { expect, test } from "bun:test";
import { smtpFailure } from "../src/smtp";

test("an SMTP failure is told apart by nodemailer's error and the address's scheme and port", () => {
  const smtp = "smtp://u:p@mail.example.com";
  const smtps = "smtps://u:p@mail.example.com";
  expect(smtpFailure(smtps, { code: "ESOCKET", message: "ssl3_get_record:wrong version number" })).toBe("useStarttls");
  expect(smtpFailure(`${smtp}:465`, { code: "ETIMEDOUT", message: "Greeting never received" })).toBe("useTls");
  expect(smtpFailure(`${smtp}:587`, { code: "ETIMEDOUT", message: "Connection timeout" })).toBe("connect");
  expect(smtpFailure(smtp, { code: "ETLS", message: "Error upgrading connection with STARTTLS" })).toBe("noStarttls");
  expect(smtpFailure(smtps, { code: "ESOCKET", message: "self-signed certificate" })).toBe("certificate");
  expect(smtpFailure(smtps, { code: "EDNS", message: "getaddrinfo ENOTFOUND mail.example.com" })).toBe("host");
  expect(smtpFailure(smtps, { code: "EAUTH", responseCode: 535, message: "bad" })).toBe("auth");
  expect(smtpFailure(smtps, { code: "EPROTOCOL", responseCode: 421, message: "try later" })).toBe("refused");
});
