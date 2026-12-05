/** A mail server on this machine for the setup's test of one: greets, offers AUTH PLAIN and no STARTTLS, signs `password` in. */
export function fakeSmtp(password = "right") {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.write("220 fake ESMTP\r\n");
      },
      data(socket, bytes) {
        for (const line of bytes.toString().split("\r\n").filter(Boolean)) {
          if (/^(EHLO|HELO)/i.test(line)) socket.write("250-fake\r\n250 AUTH PLAIN\r\n");
          else if (/^AUTH PLAIN /i.test(line)) {
            const given = Buffer.from(line.slice(11), "base64").toString().split("\0").at(-1);
            socket.write(given === password ? "235 ok\r\n" : "535 5.7.8 Authentication failed\r\n");
          } else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
          else socket.write("502 no\r\n");
        }
      },
    },
  });
  return {
    /** Plain SMTP, which the address has to allow (`requireTLS=false`): the setup otherwise asks for STARTTLS. */
    url: (secret = password, query = "?requireTLS=false") => `smtp://ana:${secret}@127.0.0.1:${server.port}${query}`,
    stop: () => server.stop(true),
  };
}
