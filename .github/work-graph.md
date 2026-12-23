<!-- witful-work-graph:begin -->

```mermaid
---
config: {"flowchart": {"rankSpacing": 90, "subGraphTitleMargin": {"bottom": 24, "top": 0}}, "layout": "dagre", "theme": "base", "themeVariables": {"edgeLabelBackground": "#F8F9F4", "lineColor": "#647D8B", "primaryTextColor": "#243746"}}
---
flowchart TB
    subgraph n8d0c7ac992af2f4913b47d425af0fe08dca35d157cbf27e40c203589b983d1fd["`project: Gmail MCP contribution fork`"]
        subgraph n1c6e6c4c02e55178e85890fc9bbed4ce046415ec8122bf38f711b779184ae2a0["`branch: Native Zod4 tool schemas (in-progress#59; active)`"]
            n3b846de61f034c49e77df67664aa395bbe39aef255acd9621f0a001751da0865["check: Upstream pull-request CI: pending at source freeze (pending#59; active)"]
            n754ab8a295983857504b6d057ff9b12d462f632713036bbc47c28ae197937dd1["check: Local regression: all 32 schemas preserved and 253 tests pass (success#59; done)"]
            neb60816405361328cf338616eb03910f39acaf21a3bb96faac460e3d4e9afad3["check: Local install, critical audit gate, typecheck, build and packaging pass (success#59; done)"]
        end
    end
    subgraph n1581e27de87bffae0bd4d745cd7964e68528d7a83e2e4c259a782d275df6f558["`project: Gmail MCP Server`"]
        n34a04005bcaf206eec990bd9637d9fdb6725e0a0c0d4aebf003f17f4c956eb5c["branch: experimental: contribution target"]
    end
    n1c6e6c4c02e55178e85890fc9bbed4ce046415ec8122bf38f711b779184ae2a0 -->|based on| n34a04005bcaf206eec990bd9637d9fdb6725e0a0c0d4aebf003f17f4c956eb5c
    click n3b846de61f034c49e77df67664aa395bbe39aef255acd9621f0a001751da0865 href "https://github.com/ArtyMcLabin/Gmail-MCP-Server/actions/workflows/ci.yml" "Open recorded work" _blank
    click n754ab8a295983857504b6d057ff9b12d462f632713036bbc47c28ae197937dd1 href "https://github.com/astrivant/Gmail-MCP-Server/blob/fix/zod4-tool-schemas/src/tool-schemas.test.ts" "Open recorded work" _blank
    click n34a04005bcaf206eec990bd9637d9fdb6725e0a0c0d4aebf003f17f4c956eb5c href "https://github.com/ArtyMcLabin/Gmail-MCP-Server/tree/3d536759d4bbc3d14034598b292cac07dfe5dded" "Open recorded work" _blank
    click neb60816405361328cf338616eb03910f39acaf21a3bb96faac460e3d4e9afad3 href "https://github.com/ArtyMcLabin/Gmail-MCP-Server/blob/3d536759d4bbc3d14034598b292cac07dfe5dded/.github/workflows/ci.yml" "Open recorded work" _blank
    classDef work fill:#F8F9F4,stroke:#647D8B,color:#243746
    style n1c6e6c4c02e55178e85890fc9bbed4ce046415ec8122bf38f711b779184ae2a0 fill:#F8F9F4,stroke:#829B85,color:#243746
    style n8d0c7ac992af2f4913b47d425af0fe08dca35d157cbf27e40c203589b983d1fd fill:#F8F9F4,stroke:#829B85,color:#243746
    class n3b846de61f034c49e77df67664aa395bbe39aef255acd9621f0a001751da0865 work
    class n754ab8a295983857504b6d057ff9b12d462f632713036bbc47c28ae197937dd1 work
    class n34a04005bcaf206eec990bd9637d9fdb6725e0a0c0d4aebf003f17f4c956eb5c work
    style n1581e27de87bffae0bd4d745cd7964e68528d7a83e2e4c259a782d275df6f558 fill:#F8F9F4,stroke:#829B85,color:#243746
    class neb60816405361328cf338616eb03910f39acaf21a3bb96faac460e3d4e9afad3 work
    linkStyle 0 stroke:#829B85,color:#243746
```

Containment shows ownership; arrows name recorded relationships.

Associated work:

- [branch: Native Zod4 tool schemas](<https://github.com/astrivant/Gmail-MCP-Server/tree/fix/zod4-tool-schemas>)
- [project: Gmail MCP contribution fork](<https://github.com/astrivant/Gmail-MCP-Server>)
- [check: Upstream pull\-request CI: pending at source freeze](<https://github.com/ArtyMcLabin/Gmail-MCP-Server/actions/workflows/ci.yml>)
- [check: Local regression: all 32 schemas preserved and 253 tests pass](<https://github.com/astrivant/Gmail-MCP-Server/blob/fix/zod4-tool-schemas/src/tool-schemas.test.ts>)
- [branch: experimental: contribution target](<https://github.com/ArtyMcLabin/Gmail-MCP-Server/tree/3d536759d4bbc3d14034598b292cac07dfe5dded>)
- [project: Gmail MCP Server](<https://github.com/ArtyMcLabin/Gmail-MCP-Server>)
- [check: Local install, critical audit gate, typecheck, build and packaging pass](<https://github.com/ArtyMcLabin/Gmail-MCP-Server/blob/3d536759d4bbc3d14034598b292cac07dfe5dded/.github/workflows/ci.yml>)

<!-- witful-work-graph:end -->
