# Edição ao vivo de arquivos Google no DougBot

![Fluxo visual de edição ao vivo](images/google-office-live-editing.svg)

## O que a PR entrega

O DougBot abre o Google Docs, Planilhas ou Apresentações dentro do painel. A aba ativa fica vinculada à próxima mensagem, então o agente recebe o arquivo certo mesmo quando o link não é colado novamente.

Antes de escrever no arquivo, o painel mostra uma prévia da mudança. O André pode aprovar apenas aquele pedido ou ativar **Aprovar sempre neste arquivo**. A regra vale para os agentes que já têm acesso ao arquivo e pode ser desligada em **Voltar a pedir aprovação**.

## Exemplos

### Texto no Google Docs

- Pedido: trocar `rascunho` por `versão final` no segundo parágrafo.
- Prévia: mostra o trecho original e o novo texto.
- Resultado: somente o trecho indicado é alterado. O restante do documento permanece igual.

### Imagem no Google Docs ou Apresentações

- Pedido: inserir ou trocar a imagem do slide 2.
- Prévia: mostra a imagem e a posição prevista.
- Resultado: a alteração aparece no histórico. **Retirar** restaura a imagem anterior, a posição e o tamanho.

### Google Planilhas

- Pedido: alterar uma célula ou o formato de um intervalo.
- Prévia: identifica a planilha e a conta Google selecionada.
- Resultado: a regra de aprovação fica isolada por planilha e por conta.

## Como revisar

1. Cole um link de Docs, Planilha ou Apresentação no DougBot.
2. Confira o aviso **Aberto ao lado** e a aba ativa.
3. Peça uma alteração pequena para ver a prévia.
4. Aprove uma vez ou ative a aprovação permanente do arquivo.
5. Confirme a mudança no editor Google embutido.

As capturas completas usadas na validação visual continuam anexadas à tarefa #8 no DougBot.

## Visão do fluxo implantado

![Visão explicativa do fluxo de edição ao vivo no DougBot](images/google-office-live-editing-explainer.png)

Esta imagem mostra a conversa, o arquivo Google aberto ao lado, as alterações feitas pelo agente e o controle **Aprovar sempre neste arquivo**.
