/** Only these exact navigation labels can be clicked hands-free in a pinned app. */
export function navigationButton(label: string) {
  return /^(?:voltar|avançar|anterior|próxim[oa]|ver detalhes|pesquisar|buscar|filtrar|expandir|recolher|back|forward|next|previous|view details|search|filter|expand|collapse)$/iu.test(
    label,
  );
}
