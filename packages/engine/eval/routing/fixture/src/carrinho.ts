export interface Item {
  nome: string;
  preco: number;
  qtd: number;
}

/** Soma de preço × quantidade de cada item. */
export function subtotal(itens: Item[]): number {
  return itens.reduce((soma, item) => soma + item.preco * item.qtd, 0);
}

/** O total depois de um cupom de desconto em reais. */
export function aplicarDesconto(total: number, cupom: number): number {
  return total - cupom;
}

/** Um valor em reais, para mostrar ao cliente. */
export function formatarBRL(valor: number): string {
  return "R$ " + valor.toFixed(2);
}
