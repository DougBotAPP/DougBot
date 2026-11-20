export interface Cliente {
  nome: string;
  cpf: string;
  email: string;
}

/** 12345678909 → 123.456.789-09 */
export function formatarCpf(cpf: string): string {
  const d = cpf.replace(/\D/g, "");
  return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9, 10)}`;
}

/** O primeiro nome, para cumprimentar. */
export function nomeCurto(nome: string): string {
  return nome.split(" ")[0] ?? nome;
}
