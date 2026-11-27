# Conta do Operador — como funciona

## Por que existe
Antes, moedas, implementos, visuais, recorde e a skin **Trenó da Obra** ficavam apenas no `localStorage` do navegador: trocar de navegador, de celular, usar aba anônima ou limpar dados **apagava tudo**. Agora o progresso fica na conta, no servidor.

## Regras de nome (único)
| Item | Regra |
|---|---|
| Tamanho | 3 a 16 caracteres |
| Caracteres | letras, números e `_` (sem espaços, sem acentos) |
| Unicidade | **case-insensitive** — `Joao`, `joao` e `JOAO` são o mesmo nome |
| Troca | o nome de exibição é sempre o nome da conta (o servidor ignora nomes enviados no multiplayer) |
| Salas | a mesma conta não pode estar em duas salas ao mesmo tempo |

## Senha
- Mínimo 6 caracteres, máximo 64.
- Guardada como hash **scrypt + salt** (nunca em texto puro).
- **Não há recuperação por e-mail.** Quem esquecer a senha perde o acesso à conta.

## Sessão
- Token aleatório de 32 bytes, válido por **30 dias**, renovado a cada uso.
- Fica no `localStorage` (`bobcat_auth_token`), então o jogador continua logado ao reabrir.
- Sair da conta (`SAIR`) devolve o progresso de **convidado** que existia antes do login.

## Onde o progresso é salvo
| Dado | Local |
|---|---|
| Moedas, implementos, níveis, visuais, equipado, recorde | `data/accounts.json` (por conta) |
| Skin limitada `xmas_2026` (recibo HMAC) | `data/shop_purchases.json` (por conta) |
| Ranking global | `data/leaderboard.json` |

O cliente envia o progresso com *debounce* de 2,5 s, e também ao minimizar/fechar a aba.

## Migração automática
- **Ao criar conta:** o progresso que já estava neste navegador vira o progresso inicial da conta.
- **Ao entrar em conta já existente:** se a conta ainda está vazia no servidor e este navegador tem progresso, o progresso local é enviado para a conta.
- **Compra antiga sem conta:** a skin comprada só com o ID do navegador é herdada pela conta no primeiro login feito nesse mesmo navegador.

## O que exige conta
- Multiplayer (criar/entrar em sala) — é o que garante nomes únicos nas salas e no ranking.
- Ranking global (só recebe resultados de corridas multiplayer).

## O que NÃO exige conta
- Corrida solo, loja, compras (inclusive a skin de Natal), dentro do próprio navegador.

## Proteções
- Limite de tentativas de login: 10 falhas em 10 min bloqueiam o IP por 1 min.
- Progresso enviado passa por saneamento no servidor (moedas negativas, níveis absurdos e IDs inválidos são corrigidos/descartados).
- Prazo da skin limitada sempre checado pelo **relógio do servidor** (31/12/2026 23h59 BRT).
