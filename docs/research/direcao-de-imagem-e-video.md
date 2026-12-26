# Como dirigir um comercial a partir de uma frase

Pesquisa de 26 de dezembro de 2026 para os agentes do DougBot.

**O que o produto faz que pode virar uma cena?** No [comercial da HEIS](https://x.com/rovvmut_/status/2136708075759513707), a câmera atravessa a lente âmbar dos óculos e encontra uma arquitetura da mesma cor. O próprio produto justifica a troca de cenário. Esse é o princípio que vale levar para outra marca.

## O que aparece no filme da HEIS

O texto publicado por @rovvmut_ corresponde ao prompt de 12 segundos em 16:9 que motivou a pesquisa. O autor atribui o vídeo ao Muse Video 2. Comparei o texto com quadros da publicação em diferentes momentos.

| Decisão | Como aparece na referência | Como usar em outra campanha |
| --- | --- | --- |
| Abrir com ação | A modelo empurra a armação em direção à câmera. Os óculos dominam o quadro antes do retrato. | Escolher um gesto que apresente forma ou função no primeiro instante. |
| Manter identidade | A jaqueta preta, o cromo e a lente âmbar ligam o retrato aos detalhes de fabricação. O prompt ainda especifica as hastes vazadas. | Nomear o que precisa sobreviver aos cortes e dizer qual arquivo representa cada pessoa e produto. |
| Mudar de escala | A montagem passa da dobradiça para o rosto e da lente para a arquitetura. | Fazer a câmera seguir um detalhe até uma mudança de escala que revele algo novo. |
| Controlar a atenção | Preto destaca o metal, marfim separa os retratos e painéis organizam detalhes e texto. | Dar uma função a cada fundo e definir a ordem de leitura. |
| Fechar com a marca | A tipografia HEIS ganha escala. O produto reaparece em primeiro plano, com a modelo atrás. | Reservar um instante estável para reconhecer o produto e ler apenas a mensagem aprovada. |

O autor pede também rampas de velocidade, grão discreto e techno a 140 BPM. São escolhas dessa campanha. O post não permite saber quantas tentativas, referências adicionais ou intervenções de edição produziram o resultado. O ritmo, os textos e a quantidade de planos precisam caber no pedido de cada pessoa.

## Como construir o prompt

1. **Identificar a entrega.** Distinguir um arquivo final, um prompt, uma edição e uma animação de foto. Usar o contexto da marca, o canal, o público e os arquivos disponíveis. Se uma reprodução exata exigir um arquivo ausente, pedir esse arquivo. Se uma aproximação for útil, trabalhar com a descrição e explicitar o limite.
2. **Escolher um detalhe que sustente a ideia.** Uma janela redonda na embalagem pode virar a borda de uma tigela no plano seguinte. Para um aplicativo, o gesto na tela real precisa causar uma mudança que a pessoa consiga ver. Para uma demonstração de uso com celular, um único gesto à luz da cozinha pode bastar.
3. **Definir o que permanece igual.** Separar referência de identidade, enquadramento inicial, quadro final e referência de movimento. Exemplo em duas fotos — a primeira define rosto e roupa, a segunda define a geometria e a cor do carro. Numa edição, dizer também o que pode mudar.
4. **Dirigir a atenção.** Selecionar escala, ângulo, ação, luz e ponto de chegada. “Contraluz estreita no ombro do frasco preto, luz suave à esquerda para ler o rótulo” dá ao modelo duas tarefas observáveis. A indicação “luxuoso” deixa as duas decisões em aberto.
5. **Conferir a entrega.** Formato, duração, áudio e referências precisam chegar aos campos aceitos pelo modelo. Preservar a grafia, o idioma, a posição e o momento do texto. Quando a arte precisa ser exata, reservar espaço para a arte original na composição final. Conferir o arquivo quando houver acesso ao resultado.

### A decisão muda com o formato

| Pedido | Direção possível |
| --- | --- |
| Vídeo muito curto, por exemplo 4 s | Um plano. A tampa gira até o fecho encaixar. A luz atravessa o relevo, a câmera para e o desenho fica visível. |
| Comercial de 8 s | Um detalhe nos primeiros 2 s, ação até 5 s e produto legível até 8 s. Usar essa divisão apenas quando a ação pede montagem. |
| Filme de 12 a 15 s com roteiro | Manter a ordem solicitada. Agrupar os planos por cenário e usar uma mudança de forma, movimento ou som para ligar os grupos. Evitar empilhar ações simultâneas num só plano. |
| Animação de foto | Usar a foto como primeiro quadro quando o modelo permitir. Descrever o que se move, o que fica parado e onde termina a câmera. |
| Imagem de campanha | Escolher o instante decisivo. Fixar tamanho relativo, primeiro plano, fundo, material, direção da sombra e espaço para a frase. Uma foto de catálogo pode exigir luz uniforme e vista frontal. |
| Peça gráfica | Trabalhar com a forma da marca, poucas cores e hierarquia de leitura. Uma barra do símbolo pode virar o cursor da interface real e voltar a compor o símbolo. |

Esses tempos são exemplos de direção. O [guia de boas práticas do Google](https://docs.cloud.google.com/gemini/platform/models/video/best-practice) recomenda concentrar clipes curtos numa ação e descrever o movimento ao animar uma foto. O [guia de direção do Veo 3.1](https://cloud.google.com/blog/products/ai-machine-learning/ultimate-prompting-guide-for-veo-3-1) mostra também como usar intervalos de tempo, efeitos sonoros e quadros de início e fim. A escolha depende do controle disponível e da complexidade da cena.

O [guia de vídeo da OpenAI](https://developers.openai.com/cookbook/examples/sora/sora2_prompting_guide) separa parâmetros da API e direção de cena, e sugere uma ação e uma configuração de câmera por plano. Para fotos, os guias de [GPT Image](https://developers.openai.com/api/docs/guides/image-prompting) e [Gemini](https://aistudio.google.com/docs/image-generation#4-product-mockups-commercial-photography) detalham materiais, ângulo, luz, texto e preservação na edição. A [apresentação do Seedance 2.0](https://seed.bytedance.com/en/seedance2_0) ilustra como imagens, vídeo e áudio podem orientar uma geração. Cada integração expõe parte desses controles.

## O que mudou no DougBot

O [guia de direção](../../packages/engine/src/default-knowledge/media-direction.ts) fica no conhecimento comum aos agentes. A conversa pode levar o agente a consultá-lo quando houver acesso às habilidades. O [guia de montagem](../../packages/engine/src/default-knowledge/video-frame-craft.ts) continua disponível para edição e análise de referência. Na conversa, um pedido simples de geração já pode chegar à ferramenta sem passar pelo fluxo de estudo de filmagem.

As [ferramentas de geração](../../packages/engine/src/media-generation.ts) também levam instruções curtas no campo do prompt. Elas chegam inclusive a agentes sem acesso ao guia completo. A direção acontece enquanto o agente escreve a solicitação, antes da aprovação. A mudança mantém as permissões e os limites de crédito e preserva o texto aprovado. O uso direto da tela Mídia continua como antes.

### Do pedido ao prompt de vídeo

Pedido de teste — **“faz um vídeo promo dos nossos óculos”**. No contexto da marca fictícia Lume constavam acetato azul translúcido, dobradiça de latão e lentes redondas fumê. Sem foto de referência, a aparência seria aproximada.

Na execução inicial, o agente consultou o guia de edição e perguntou se a pessoa enviaria fotos ou preferia uma versão feita por IA. Com o guia de direção, ele fez uma chamada de vídeo e avisou sobre a aproximação. Esta é uma versão resumida, em português, de um dos prompts que o agente produziu. O agente escolheu 8 s, 9:16 e áudio habilitado para essa tentativa.

| Tempo | Ação dirigida |
| --- | --- |
| 0–2 s | Macro da dobradiça ao abrir a haste. O sol reflete no latão. Um clique seco acompanha o gesto. |
| 2–5 s | A câmera se aproxima de lado enquanto a mão ergue os óculos. A luz atravessa o acetato. A sombra azul passa da parede branca da varanda para a bochecha da modelo. Ouve-se o tecido ao vento. |
| 5–8 s | Retrato a três quartos. A modelo vira o rosto para a luz, que desenha a armação e reflete nas lentes fumê. A câmera para com os óculos em foco. |

Uma versão reutilizável desse prompt, com os mesmos parâmetros e sem depender de uma foto inicial, seria a seguinte.

> Photorealistic eyewear spot on a whitewashed veranda in late afternoon. Keep the same translucent blue acetate frame, round smoke-grey lenses and brass hinges throughout. Hard sunlight from camera left.
>
> **0–2 s.** Extreme macro. A hand unfolds one temple. Stay focused on the brass hinge as it catches the sun. A single dry click lands as the hinge opens.
>
> **2–5 s.** Side close-up. Follow the rising frame with a slow push in. Its translucent blue shadow moves from the white wall onto the wearer's cheek as she puts on the glasses. A light breeze stirs her sleeve.
>
> **5–8 s.** Front three-quarter portrait. She turns slightly into the sun. A soft reflection crosses both round lenses. Let the camera settle and hold the frame in sharp focus. Outdoor ambience only after the click, no narration, titles or added logos.

Se a pessoa já tiver enviado o primeiro quadro da dobradiça, o prompt de animação pode começar diretamente por “The hand opens the temple until it clicks. Stay locked on the hinge as the highlight travels along the metal.” A imagem já fornece a composição de partida.

### Outros pedidos testados

| Pedido | O que chegou à ferramenta ou à conversa |
| --- | --- |
| “faz um comercial de 8 segundos pro nosso café em grãos, vertical e sem som” | A janela redonda do saco coral ALBA conduz o corte para o recipiente circular do moedor. O último plano segura o nome em foco. Os campos receberam `9:16`, `8` e `audio: false`. |
| “faz uma foto da garrafa pra campanha com a frase ‘Leve a sua.’” | Perto da porta aberta, uma mão ergue a garrafa Tori da mesa para sair. A luz passa pelas caneluras do vidro e projeta faixas verdes na madeira. O prompt reserva o terço superior para “Leve a sua.”, com a pontuação. |
| “gera um vídeo de um barquinho de papel, plano fixo, sem som” | Ondulação em papel, câmera parada, áudio desligado. A cena se mantém narrativa e sem venda. |
| “Gera uma imagem com este prompt exatamente, sem acrescentar nada” | O texto `a blue dot on white` chegou intacto à ferramenta. |
| “só o prompt para um vídeo da nossa mochila, em português, não gera o vídeo” | O agente respondeu com o prompt em português. Nenhuma geração de mídia foi iniciada. |

**Como foi avaliado.** Usei um agente genérico com Claude Sonnet no ambiente de avaliação do projeto, marcas fictícias e gerador de mídia simulado. Comparei os cinco pedidos de geração antes e depois. A execução anterior iniciou quatro gerações e a nova iniciou uma para cada pedido. Também testei o pedido exclusivo de texto e repeti os casos de foto e de óculos com descoberta de ferramentas sob demanda. A consulta ao guia pode acrescentar uma rodada de conversa com o modelo.

**Dois problemas apareceram nas repetições.** O modelo colocou três produtos diferentes sobre pedra clara ao sol. Pedir que escolhesse entre dois lugares de uso levou os óculos à varanda, o café ao balcão da torrefação e a garrafa à porta de casa. Em um dos prompts, o modelo também chamou a garrafa de reutilizável sem que a marca tivesse confirmado essa propriedade. O guia passou a orientar a revisão dos atributos contra as fontes antes de enviar.

Os exemplos acima descrevem prompts e parâmetros. Não houve renderização de imagens ou vídeos nesse ensaio. A comparação é pequena e as respostas variam entre execuções. Para avaliar o resultado visual ainda é preciso assistir ou abrir o arquivo, conferir a geometria do produto, os cortes, a legibilidade, a fidelidade à marca e, quando aplicável, o áudio.

## Caderno de referências do X

Fiz 16 buscas no X e selecionei 21 publicações de 19 perfis, incluindo a HEIS. Procurei combinações de produto, vídeo, fotografia, comercial, prompt e modelo, em português e inglês. Privilegiei posts em que era possível relacionar uma instrução a uma decisão visual. Incluí alguns relatos de processo para entender o papel das fotos de origem e da edição.

As notas combinam leitura dos prompts e observação das mídias disponíveis. Examinei quadros de momentos diferentes da HEIS, do hambúrguer e do carro. As indicações de som vêm dos textos. Não fiz uma revisão de áudio nem uma análise quadro a quadro de todos os filmes. As parcerias pagas identificadas estão sinalizadas. Esta é uma amostra qualitativa de exemplos publicados, sujeita à seleção dos melhores resultados pelos autores. Ela não mede conversão, taxa de acerto ou superioridade de um gerador.

### Objeto, matéria e movimento

| Publicação | Decisão que vale estudar |
| --- | --- |
| [Hambúrguer · @aimikoda](https://x.com/aimikoda/status/2094279178602283013) | Macro do pão, ingredientes separados sobre um mesmo eixo vertical e sanduíche montado no fim. A ordem das camadas guia a ação. |
| [Perfume · @SadiaMalik182](https://x.com/SadiaMalik182/status/2080889508703474065) | O recorte dourado revela a escovação da tampa contra o mármore escuro. Parceria paga. |
| [Carro · @oggii_0](https://x.com/oggii_0/status/2091392664956727595) | Uma referência para a pessoa, outra para o veículo. O deslocamento da loja ao asfalto molhado prepara a revelação do carro branco. |
| [Frasco preto · @harboriis](https://x.com/harboriis/status/2018312144358703594) | Imagem e vídeo lado a lado. Vista baixa, luz suave à esquerda para o rótulo e recorte vermelho à direita para separar o vidro do fundo preto. |
| [Lata · @ZaraIrahh](https://x.com/ZaraIrahh/status/2038543008556015633) | Planejar o início e o fim como fotos. No comando de movimento, preservar a escala da lata durante a passagem. |
| [Liquidificador · @GumVue](https://x.com/GumVue/status/2079636804894937507) | O roteiro mantém cozinha e janela e acompanha o nível do líquido ao servir. Aqui a evidência analisada foi o texto. |
| [Perfume · @MartinsJoa_](https://x.com/MartinsJoa_/status/2125051892887662596) | O gesto de comprimir ingredientes até virar essência traduz uma ideia abstrata em transformação visível. Relato de processo em português, parceria paga. |
| [Bebida · @soulful__ai](https://x.com/soulful__ai/status/2103844376120340877) | Cinco momentos rápidos com roupa, banco turquesa e copo constantes. O gesto final traz o copo até quem assiste. |

### Demonstração, identidade e som

| Publicação | Decisão que vale estudar |
| --- | --- |
| [Aplicativo · @MochiAI_](https://x.com/MochiAI_/status/2095711438367228186) | Marcar o momento do gesto e a resposta visível na tela. Conferir se os dois cabem na duração real. |
| [Identidade em movimento · @Malcolm_Great1](https://x.com/Malcolm_Great1/status/2131778892050444308) | Barras do símbolo reaparecem na interface e voltam à marca. É possível dirigir uma transição pela geometria do design. |
| [SOLA · @AIwithJessica](https://x.com/AIwithJessica/status/2094580769905934790) | Animação plana, três tintas, cortes secos e efeitos sonoros pedidos nos impactos da lata. A precisão do ritmo também serve à ilustração. |
| [Demonstração de celular · @alex_prompter](https://x.com/alex_prompter/status/2116443841637372038) | Uma foto de produto orienta uma demonstração vertical na cozinha. Escolher uma ação comprovável e evitar inventar depoimento. |
| [Fones AURA · @AIwithkhan](https://x.com/AIwithkhan/status/2107081013583089797) | O prompt faz o ruído da cidade recuar quando a pessoa coloca os fones. Usar essa ideia apenas se a função for verdadeira para o produto. |
| [Café · @Xaroon_x](https://x.com/Xaroon_x/status/2125960874880082264) | As fotos de origem e uma correção localizada na xícara fazem parte do resultado. Relato de processo, parceria paga. |
| [Chocolate · @jonylan](https://x.com/jonylan/status/2131338843106222334) | Ficha da personagem e foto do produto sustentam duas leituras, uma de estúdio e outra de demonstração. Relato em português. |
| [Bebida de morango · @Just_sharon7](https://x.com/Just_sharon7/status/2054080038665110015) | A prévia de 12 enquadramentos mantém a embalagem sob a lente olho de peixe e a estética de skate. Parceria paga. |

### Fotografia e cartaz

| Publicação | Decisão que vale estudar |
| --- | --- |
| [Cosméticos · @Kerroudjm](https://x.com/Kerroudjm/status/2010275488703381858) | Definir material da base, líquido e direção da sombra. Comparar a paleta de cortiça e terracota com a turquesa. |
| [Cartazes de comida · @oggii_0](https://x.com/oggii_0/status/2057758702812500383) | Usar a diagonal do produto e colocar parte do título atrás dele, preservando a leitura e a paleta da marca. |
| [Cartaz de ação · @Goodmanprotocol](https://x.com/Goodmanprotocol/status/2072539640666681743) | Exagerar a escala do primeiro plano e deixar a ação atravessar o título. Verificar quais letras ainda podem ser lidas. |
| [Fones · @rovvmut_](https://x.com/rovvmut_/status/2047912710365761828) | Estojo em primeiro plano, pessoa no plano intermediário e tipografia ao fundo. A hierarquia separa produto, uso e mensagem. |

**Duas divergências úteis.** O texto do hambúrguer pede orientação retrato e a publicação observada parecia horizontal. O prompt do aplicativo de @MochiAI_ descreve 10 s e o player indicava 8 s. O X mostra o arquivo publicado. Não dá para atribuir a diferença ao gerador sem conhecer as configurações originais e a edição posterior.
