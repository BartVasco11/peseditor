# Prisma Postgres — identidade e versionamento de jogadores/staff

Data: 20/12/2026

## Problemas encontrados

A auditoria encontrou dois problemas estruturais:

1. player_version tinha a restrição UNIQUE (source_id, source_player_id). Isso permitia apenas uma versão de cada jogador por fonte, impedindo armazenar várias edições/temporadas do mesmo indivíduo.
2. Sete dos doze registros de jogadores usavam um identificador pv_ de versão como source_player_id e não tinham uma linha correspondente em person_entity. Cinco jogadores estavam corretamente ligados por pe_. Isso criava risco de confundir identidade de pessoa com identidade de versão.

Os registros de origem eram biografias, não fichas de edições de jogos. Por isso, os campos de atributos e o perfil físico estavam vazios; não se deve inventar atributos, idade, altura ou peso.

## Correção aplicada

Script: scripts/migrate-prisma-version-identity.ts

Antes da alteração, o script gerou backup JSON dos registros player_version, staff_version e person_entity em Staging. A execução foi testada em --dry-run e depois aplicada dentro de uma transação.

- Criou/normalizou uma entidade person_entity por indivíduo e fonte.
- Manteve os pe_/se_ já válidos.
- Criou IDs pe_ para os sete jogadores que estavam órfãos.
- Atualizou player_version.source_player_id para apontar para person_entity.entity_id.
- Adicionou staff_version.source_staff_id e o vínculo correspondente.
- Garantiu que raw_record['Id.'] corresponde ao ID canônico do Supabase quando a identidade foi comprovada.
- Recalculou IDs estáveis de versão pv_/sv_, distintos dos IDs de pessoa.
- Removeu UNIQUE (source_id, source_player_id) e manteve índice não único para consulta.
- Adicionou FKs de player_version.source_player_id e staff_version.source_staff_id para person_entity.entity_id.
- Adicionou índice único parcial por (source_id, entity_type, canonical_entity_id) para impedir duplicação da mesma pessoa canônica dentro da mesma fonte.

## Invariantes do fluxo daqui em diante

- canonical_player_id / canonical_staff_id é o identificador canônico da pessoa; é o valor apresentado como Id.
- source_player_id / source_staff_id identifica a entidade da fonte, não a edição do jogo.
- version_id identifica uma versão específica e pode variar por jogo, edição, temporada, atributos ou perfil físico.
- O mesmo indivíduo pode ter várias versões na mesma fonte; elas não colidem porque version_id é único e source_player_id é estável por indivíduo.
- A identidade é resolvida antes de gerar a entidade de origem. IDs de versão antigos (pv_/sv_) nunca são aceitos como IDs de pessoa.
- Se a identidade canônica for confirmada, o Id. e o FK canônico são gravados. Se houver ambiguidade, a entidade/versão ainda pode ser persistida com metadados, mas atributos numéricos ficam em quarentena.
- Atributos alternativos são limitados atributo a atributo ao correspondente canônico. Chaves sem crosswalk não são comparadas por aproximação.
- Campos físicos são específicos da fase: age ou faixa, height_cm, weight_kg, referência temporal e fonte. Ausência de evidência não bloqueia o registro, mas permanece explicitamente nula/pendente.

## Verificação após migração

- 12 versões de jogadores.
- 7 versões de staff.
- 12 entidades player e 7 entidades staff.
- 12/12 versões de jogadores ligadas a person_entity.
- 7/7 versões de staff ligadas a person_entity.
- 12/12 canonical_player_id confirmados por ID canônico do Supabase.
- 7/7 canonical_staff_id confirmados.
- Zero divergências no campo Id.
- Zero atributos acima do limite canônico.
- Zero duplicatas por fonte/tipo/ID canônico.

Os 12 registros de jogadores e 7 de staff são biografias (version_label = biografia), não edições PES/WE/FM. Por isso, todos os 12 registros de jogador ainda estão sem idade, altura e peso por fase, e os 12+7 não contêm atributos de jogo. Esses dados devem ser acrescentados quando houver fonte e referência temporal específicas; os registros biográficos já estão preservados e não foram descartados.

## Fonte canônica e cache

Supabase permanece somente leitura e fonte de verdade. A atualização do benchmark agora carrega o snapshot Supabase, compara o espelho Weaviate por IDs, nomes, nacionalidades e os 26 atributos, e usa Weaviate somente quando a comparação é integralmente igual. Se houver divergência ou indisponibilidade do Weaviate, o cache usa o snapshot Supabase. O Redis usa uma nova chave v3 para invalidar o snapshot anterior.
