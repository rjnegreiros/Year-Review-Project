import json
import re
import shutil
from collections import defaultdict
from pathlib import Path

ARQUIVO = Path("ytm-uploads-map.json")
BACKUP = ARQUIVO.with_name("ytm-uploads-map.backup.json")

def normalizar_id(chave: str) -> str:
    s = str(chave).strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{8,16}", s):
        return s
    m = re.search(r"[?&]v=([A-Za-z0-9_-]{8,16})", s) or re.search(r"youtu\.be/([A-Za-z0-9_-]{8,16})", s)
    return m.group(1) if m else s

def mesclar(anterior, novo):
    if isinstance(anterior, dict) and isinstance(novo, dict):
        res = dict(anterior)
        for campo, val in novo.items():
            # Mantém o valor preenchido; se ambos tiverem texto, prefere o último
            if str(val or "").strip() or not str(res.get(campo) or "").strip():
                res[campo] = val
        return res
    return novo if str(novo or "").strip() else anterior

duplicatas = 0

def resolver_pares(pairs):
    global duplicatas
    resultado = {}
    for k, v in pairs:
        k_norm = (
            normalizar_id(k)
            if isinstance(v, dict) or (isinstance(v, str) and k.strip() not in {"title", "artist", "cover"})
            else k.strip()
        )
        if k_norm in resultado:
            duplicatas += 1
            anterior = resultado[k_norm]
            final = mesclar(anterior, v)
            if anterior == v:
                print(f"[Duplicata idêntica removida] {k_norm}")
            else:
                print(
                    f"[Duplicata mesclada] {k_norm}\n"
                    f"  antes: {anterior}\n"
                    f"  novo:  {v}\n"
                    f"  ficou: {final}"
                )
            resultado[k_norm] = final
        else:
            resultado[k_norm] = v
    return resultado

raw = ARQUIVO.read_text(encoding="utf-8-sig")
dados = json.loads(raw, object_pairs_hook=resolver_pares)

shutil.copy2(ARQUIVO, BACKUP)
ARQUIVO.write_text(json.dumps(dados, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

print(f"\nPronto: {duplicatas} duplicata(s) de chave limpa(s). Total atual: {len(dados)} faixas.")
print(f"Backup salvo em: {BACKUP.name}")

# Apenas avisa (não remove) se o mesmo título + artista aparecer em IDs diferentes
por_musica = defaultdict(list)
for vid, val in dados.items():
    if isinstance(val, dict):
        t = str(val.get("title") or "").strip().lower()
        a = str(val.get("artist") or "").strip().lower()
    else:
        t, a = str(val or "").strip().lower(), ""
    if t:
        por_musica[(t, a)].append(vid)

repetidas = {k: v for k, v in por_musica.items() if len(v) > 1}
if repetidas:
    print("\nMesma música em videoIds diferentes (verifique manualmente se é intencional):")
    for (t, a), ids in repetidas.items():
        print(f"  - {t} ({a or 'sem artista'}): {', '.join(ids)}")