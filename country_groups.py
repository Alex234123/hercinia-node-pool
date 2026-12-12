#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Country grouping for the Hercinia node pool (Alex234123/hercinia-node-pool).

Hybrid classification rule (approved 2026-12-08):
  1. Name first: the node name usually reflects the node's exit / real
     location (Chinese name, flag emoji, or country code). This already
     covers ~93% of nodes.
  2. Only nodes with NO name marker get a GeoIP lookup on their server IP
     (ip-api.com batch endpoint, free, no key). The server field may be a
     domain; ip-api accepts domains.
  3. Name always wins on any conflict. In particular, if the resolved IP
     belongs to Cloudflare (the node is CDN-fronted), the GeoIP country is
     the CDN's location, not the node's -- so a Cloudflare IP never
     overrides the name, and an unmarked Cloudflare-fronted node is left
     unclassified (falls into "其他") instead of being misfiled as US.
  4. GeoIP failure (unresolvable domain, private/reserved IP, API error)
     puts the node in "其他". If the GeoIP API call itself fails entirely,
     grouping falls back to name-only for that run and NEVER breaks the
     deploy.

Two ways to use this file:
  A. Inline into update_pool.py (the approved plan): copy the CORE section
     (marked below) into update_pool.py before build_final_subscription(),
     add `import ipaddress` (requests is already imported there), and wire
     it up as shown in PATCH.diff.
  B. Standalone post-processor (fallback if update_pool.py cannot be
     pushed): run `python3 country_groups.py dist/clash.yaml` after
     update_pool.py; it rewrites the proxy-groups in place. See PATCH.md.

No secrets or API keys anywhere.
"""

import ipaddress
import re

import requests
import yaml

# ---------------------------------------------------------------------------
# YAML scalar quoting guard.
#
# PyYAML and Go YAML (mihomo / Clash Mi core) disagree on bare scalars:
# PyYAML reads 2351e1 as a string (its float resolver requires a dot),
# Go YAML reads it as the float 23510. A REALITY short-id of that shape,
# emitted unquoted, makes the core hex-decode a mangled digit string and
# reject the whole subscription ("invalid REALITY short ID", live
# 2026-12-12). This script re-dumps clash.yaml/sub.yaml in place, so it
# must re-apply the same quoting update_pool.py applied, or the quotes
# are lost. Keep this block in sync with update_pool.py.
# ---------------------------------------------------------------------------

class _QuotedStr(str):
    """A string PyYAML must emit double-quoted."""


def _represent_quoted_str(dumper, data):
    return dumper.represent_scalar("tag:yaml.org,2002:str", str(data), style='"')


yaml.add_representer(_QuotedStr, _represent_quoted_str)
yaml.add_representer(_QuotedStr, _represent_quoted_str, Dumper=yaml.SafeDumper)

_YAML_NONSTRING_RES = tuple(re.compile(p) for p in (
    r"^$",                                                        # empty
    r"^(~|null|Null|NULL)$",                                      # null
    r"^(true|True|TRUE|false|False|FALSE|yes|Yes|YES|no|No|NO"
    r"|on|On|ON|off|Off|OFF|y|Y|n|N)$",                           # bool
    r"^[-+]?[0-9][0-9_]*$",                                       # int
    r"^0x[0-9a-fA-F_]+$",                                         # hex int
    r"^0o[0-7_]+$",                                               # octal int
    r"^0b[01_]+$",                                                # binary int
    r"^[-+]?[0-9][0-9_]*(:[0-5]?[0-9])+$",                       # sexagesimal
    r"^[-+]?([0-9][0-9_]*)?\.[0-9_]*([eE][-+]?[0-9]+)?$",        # float with dot
    r"^[-+]?[0-9][0-9_]*[eE][-+]?[0-9]+$",                       # exponent float, no dot
    r"^[-+]?\.(inf|Inf|INF)$",
    r"^\.(nan|NaN|NAN)$",
    r"^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}([Tt ]|$)",                 # timestamp
))

# Clash-schema keys whose values are numeric/bool. If a source stored one
# as a string, Go YAML's numeric/bool resolution is what makes it load
# today; quoting it would change its type, so leave those scalars alone.
_YAML_TYPED_KEYS = frozenset({
    "port", "alterId", "interval", "tolerance", "mtu", "cwnd",
    "routing-mark", "max-connections", "min-idle-connections",
    "max-keep-alive", "keep-alive-interval", "keep-alive-idle",
    "recv-window", "recv-window-conn", "max-open-streams",
    "initial-stream-receive-window", "initial-connection-receive-window",
    "udp", "tfo", "mptcp", "skip-cert-verify", "disable-keep-alive",
    "lazy",
})


def _needs_yaml_quotes(value):
    return any(rx.match(value) for rx in _YAML_NONSTRING_RES)


def _quote_yaml_scalars(node, key=None):
    """Return a copy of node with ambiguous string scalars force-quoted.

    Applied to a whole Clash config before yaml.dump so the regrouped
    clash.yaml/sub.yaml stay safe for Go YAML parsers. Non-string values
    pass through untouched.
    """
    if isinstance(node, dict):
        return {
            (_QuotedStr(k) if isinstance(k, str) and _needs_yaml_quotes(k) else k):
                _quote_yaml_scalars(v, k)
            for k, v in node.items()
        }
    if isinstance(node, (list, tuple)):
        return [_quote_yaml_scalars(v) for v in node]
    if key == "short-id":
        if isinstance(node, str):
            return _QuotedStr(node)
        if isinstance(node, bool):
            return node
        if isinstance(node, int):
            return _QuotedStr(str(node))
        if isinstance(node, float) and node.is_integer():
            return _QuotedStr(str(int(node)))
        return node
    if isinstance(node, str) and key not in _YAML_TYPED_KEYS \
            and _needs_yaml_quotes(node):
        return _QuotedStr(node)
    return node

# ============================== BEGIN CORE ==============================
# (This section is what PATCH.diff inlines into update_pool.py.)

# Country markers matched against the node name: Chinese name, flag emoji,
# or a 2-letter code followed by '-' or '_' (e.g. "US-", "US_speednode").
COUNTRY_MARKERS = {
    "美国": ["美国", "🇺🇸", "US-", "US_"],
    "日本": ["日本", "🇯🇵", "JP-", "JP_"],
    "德国": ["德国", "🇩🇪", "DE-", "DE_"],
    "法国": ["法国", "🇫🇷", "FR-", "FR_"],
    "英国": ["英国", "🇬🇧", "GB-", "GB_"],
    "新加坡": ["新加坡", "🇸🇬", "SG-", "SG_"],
    "香港": ["香港", "🇭🇰", "HK-", "HK_"],
    "台湾": ["台湾", "🇹🇼", "TW-", "TW_"],
    "加拿大": ["加拿大", "🇨🇦", "CA-", "CA_"],
    "巴西": ["巴西", "🇧🇷", "BR-", "BR_"],
    "荷兰": ["荷兰", "🇳🇱", "NL-", "NL_"],
    "韩国": ["韩国", "🇰🇷", "KR-", "KR_"],
    "俄罗斯": ["俄罗斯", "🇷🇺", "RU-", "RU_"],
    "意大利": ["意大利", "🇮🇹", "IT-", "IT_"],
    "西班牙": ["西班牙", "🇪🇸", "ES-", "ES_"],
    "澳大利亚": ["澳大利亚", "🇦🇺", "AU-", "AU_"],
    "印度": ["印度", "🇮🇳", "IN-", "IN_"],
    "越南": ["越南", "🇻🇳", "VN-", "VN_"],
    "泰国": ["泰国", "🇹🇭", "TH-", "TH_"],
    "马来西亚": ["马来西亚", "🇲🇾", "MY-", "MY_"],
    "瑞士": ["瑞士", "🇨🇭", "CH-", "CH_"],
    "瑞典": ["瑞典", "🇸🇪", "SE-", "SE_"],
    "挪威": ["挪威", "🇳🇴", "NO-", "NO_"],
    "芬兰": ["芬兰", "🇫🇮", "FI-", "FI_"],
    "波兰": ["波兰", "🇵🇱", "PL-", "PL_"],
    "土耳其": ["土耳其", "🇹🇷", "TR-", "TR_"],
    "以色列": ["以色列", "🇮🇱", "IL-", "IL_"],
    "伊朗": ["伊朗", "🇮🇷", "IR-", "IR_"],
    "乌克兰": ["乌克兰", "🇺🇦", "UA-", "UA_"],
    "墨西哥": ["墨西哥", "🇲🇽", "MX-", "MX_"],
    "阿根廷": ["阿根廷", "🇦🇷", "AR-", "AR_"],
    "智利": ["智利", "🇨🇱", "CL-", "CL_"],
    "南非": ["南非", "🇿🇦", "ZA-", "ZA_"],
    "埃及": ["埃及", "🇪🇬", "EG-", "EG_"],
    "尼日利亚": ["尼日利亚", "🇳🇬", "NG-", "NG_"],
    "肯尼亚": ["肯尼亚", "🇰🇪", "KE-", "KE_"],
    "菲律宾": ["菲律宾", "🇵🇭", "PH-", "PH_"],
    "印度尼西亚": ["印度尼西亚", "🇮🇩", "ID-", "ID_"],
    "比利时": ["比利时", "🇧🇪", "BE-", "BE_"],
    "奥地利": ["奥地利", "🇦🇹", "AT-", "AT_"],
    "爱尔兰": ["爱尔兰", "🇮🇪", "IE-", "IE_"],
    "葡萄牙": ["葡萄牙", "🇵🇹", "PT-", "PT_"],
    "希腊": ["希腊", "🇬🇷", "GR-", "GR_"],
    "捷克": ["捷克", "🇨🇿", "CZ-", "CZ_"],
    "匈牙利": ["匈牙利", "🇭🇺", "HU-", "HU_"],
    "罗马尼亚": ["罗马尼亚", "🇷🇴", "RO-", "RO_"],
    "保加利亚": ["保加利亚", "🇧🇬", "BG-", "BG_"],
    "克罗地亚": ["克罗地亚", "🇭🇷", "HR-", "HR_"],
    "爱沙尼亚": ["爱沙尼亚", "🇪🇪", "EE-", "EE_"],
    "拉脱维亚": ["拉脱维亚", "🇱🇻", "LV-", "LV_"],
    "立陶宛": ["立陶宛", "🇱🇹", "LT-", "LT_"],
    "冰岛": ["冰岛", "🇮🇸", "IS-", "IS_"],
    "摩尔多瓦": ["摩尔多瓦", "🇲🇩", "MD-", "MD_"],
    "格鲁吉亚": ["格鲁吉亚", "🇬🇪", "GE-", "GE_"],
    "哈萨克斯坦": ["哈萨克斯坦", "🇰🇿", "KZ-", "KZ_"],
    "乌兹别克斯坦": ["乌兹别克斯坦", "🇺🇿", "UZ-", "UZ_"],
    "蒙古": ["蒙古", "🇲🇳", "MN-", "MN_"],
    "尼泊尔": ["尼泊尔", "🇳🇵", "NP-", "NP_"],
    "孟加拉": ["孟加拉", "🇧🇩", "BD-", "BD_"],
    "斯里兰卡": ["斯里兰卡", "🇱🇰", "LK-", "LK_"],
    "柬埔寨": ["柬埔寨", "🇰🇭", "KH-", "KH_"],
    "老挝": ["老挝", "🇱🇦", "LA-", "LA_"],
    "缅甸": ["缅甸", "🇲🇲", "MM-", "MM_"],
    "文莱": ["文莱", "🇧🇳", "BN-", "BN_"],
    "中国": ["中国", "🇨🇳", "CN-", "CN_"],
    "丹麦": ["丹麦", "🇩🇰", "DK-", "DK_"],
    "沙特": ["沙特", "🇸🇦", "SA-", "SA_"],
    "阿联酋": ["阿联酋", "🇦🇪", "AE-", "AE_"],
    "阿尔巴尼亚": ["阿尔巴尼亚", "🇦🇱", "AL-", "AL_"],
}

# Bare 3-letter codes (USA, GBR, ...). Matched with a regex requiring a
# non-letter boundary on both sides, so "TEST" is not mistaken for
# Estonia ("EST") and "USAGE" is not mistaken for the US.
CODE_TO_COUNTRY = {
    "USA": "美国", "GBR": "英国", "DEU": "德国", "FRA": "法国",
    "JPN": "日本", "KOR": "韩国", "SGP": "新加坡", "HKG": "香港",
    "TWN": "台湾", "CAN": "加拿大", "NLD": "荷兰", "SWE": "瑞典",
    "RUS": "俄罗斯", "ITA": "意大利", "ESP": "西班牙", "EST": "爱沙尼亚",
}

# The 8 main country groups, in display order, plus the catch-all group.
MAIN_COUNTRIES = ["美国", "英国", "荷兰", "德国", "意大利", "日本", "香港", "台湾"]
GROUP_DISPLAY = {
    "美国": "🇺🇸 美国", "英国": "🇬🇧 英国", "荷兰": "🇳🇱 荷兰",
    "德国": "🇩🇪 德国", "意大利": "🇮🇹 意大利", "日本": "🇯🇵 日本",
    "香港": "🇭🇰 香港", "台湾": "🇹🇼 台湾",
}
OTHER_GROUP = "🌍 其他"

# GeoIP: only the 8 main countries matter for grouping; any other country
# code lands in "其他" by design, so it is not recorded.
GEOIP_MAIN_CODES = {
    "US": "美国", "GB": "英国", "NL": "荷兰", "DE": "德国",
    "IT": "意大利", "JP": "日本", "HK": "香港", "TW": "台湾",
}

IP_API_BATCH_URL = "http://ip-api.com/batch"  # free tier, no key, HTTP only

# Cloudflare's published IP ranges. A node whose server IP is inside one of
# these is CDN-fronted: GeoIP returns Cloudflare's location, not the node's.
CLOUDFLARE_NETWORKS = [
    "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
    "104.16.0.0/13", "104.24.0.0/14", "108.162.192.0/18",
    "131.0.72.0/22", "141.101.64.0/18", "162.158.0.0/15",
    "172.64.0.0/13", "173.245.48.0/20", "188.114.96.0/20",
    "190.93.240.0/20", "197.234.240.0/22", "198.41.128.0/17",
    "199.27.128.0/21",
]
_CLOUDFLARE_NETS = [ipaddress.ip_network(n) for n in CLOUDFLARE_NETWORKS]


def _compile_markers():
    compiled = []
    for country, markers in COUNTRY_MARKERS.items():
        for m in markers:
            compiled.append((re.compile(re.escape(m)), country))
    for code, country in CODE_TO_COUNTRY.items():
        compiled.append(
            (re.compile(r"(?<![A-Za-z])" + code + r"(?![A-Za-z])"), country))
    return compiled


_MARKER_RES = _compile_markers()


def classify_country_by_name(name):
    """Return the country (Chinese name) found in the node name, or None.

    When a name carries several markers, the one appearing earliest wins
    (e.g. "🇹🇼 🇨🇳 台湾" -> 台湾, not 中国).
    """
    best = None
    for rx, country in _MARKER_RES:
        m = rx.search(name)
        if m and (best is None or m.start() < best[0]):
            best = (m.start(), country)
    return best[1] if best else None


def is_cloudflare_ip(ip):
    """True if the IP belongs to one of Cloudflare's published ranges."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return any(addr in net for net in _CLOUDFLARE_NETS)


def geoip_lookup(servers):
    """Batch GeoIP lookup for a list of server hosts (IPs or domains).

    Returns {server: country} for servers that resolved to one of the 8
    main countries. Servers that fail, resolve to another country, or sit
    behind Cloudflare are simply absent from the result (callers treat
    absence as "其他"). On ANY total failure (network error, rate limit,
    unexpected response) returns {} so grouping falls back to name-only
    and the deploy is never broken.
    """
    servers = sorted({str(s) for s in servers if s})
    if not servers:
        return {}
    result = {}
    try:
        for i in range(0, len(servers), 100):
            chunk = servers[i:i + 100]
            payload = [
                {"query": s, "fields": "status,country,countryCode,query"}
                for s in chunk
            ]
            resp = requests.post(IP_API_BATCH_URL, json=payload, timeout=20)
            data = resp.json()
            if not isinstance(data, list):
                print(f"[CountryGroup] GeoIP batch rejected: {data!r}")
                return {}
            for query, item in zip(chunk, data):
                if not isinstance(item, dict) or item.get("status") != "success":
                    continue
                resolved_ip = item.get("query", "")
                if is_cloudflare_ip(resolved_ip):
                    continue
                country = GEOIP_MAIN_CODES.get(item.get("countryCode") or "")
                if country:
                    result[query] = country
    except Exception as e:
        print(f"[CountryGroup] GeoIP lookup failed ({e}); "
              "falling back to name-only grouping.")
        return {}
    return result


def group_nodes_by_country(final_proxies):
    """Classify already-renamed proxy dicts (each with 'name' and 'server').

    Returns an ordered dict {group display name: [proxy names]} containing
    only non-empty groups (a country with zero nodes gets no group).
    """
    name_country = []
    unmarked_servers = []
    for node in final_proxies:
        country = classify_country_by_name(str(node.get("name", "")))
        name_country.append(country)
        if country is None:
            unmarked_servers.append(str(node.get("server", "")))
    geo = geoip_lookup(unmarked_servers) if unmarked_servers else {}
    grouped = {GROUP_DISPLAY[c]: [] for c in MAIN_COUNTRIES}
    grouped[OTHER_GROUP] = []
    for node, country in zip(final_proxies, name_country):
        if country is None:
            country = geo.get(str(node.get("server", "")), OTHER_GROUP)
        if country in GROUP_DISPLAY:
            grouped[GROUP_DISPLAY[country]].append(node["name"])
        else:
            grouped[OTHER_GROUP].append(node["name"])
    return {k: v for k, v in grouped.items() if v}


def build_country_proxy_groups(grouped):
    """Turn {group display name: [proxy names]} into Clash proxy-group dicts.

    url-test, same test URL / interval / tolerance as the existing
    "⚡ 自动优选" group, so Clash auto-picks the fastest node per country.
    """
    groups = []
    for display, names in grouped.items():
        if not names:
            continue
        groups.append({
            "name": display,
            "type": "url-test",
            "url": "https://www.google.com/generate_204",
            "interval": 300,
            "tolerance": 50,
            "proxies": list(names),
        })
    return groups

# =============================== END CORE ===============================


# ---------------------------------------------------------------------------
# Standalone post-processor adapter (only used when run as a script).
# Reads an already generated clash.yaml / sub.yaml, rebuilds its
# proxy-groups with country groups, and writes it back. Never raises:
# on any error the file is left untouched and False is returned.
# ---------------------------------------------------------------------------

def regroup_clash_yaml(path):
    """Rewrite proxy-groups in an existing clash.yaml file in place."""
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
        header_lines = []
        for line in text.splitlines():
            if line.startswith("#"):
                header_lines.append(line)
            else:
                break
        header = "\n".join(header_lines)
        config = yaml.safe_load(text)
        proxies = config.get("proxies") or []
        grouped = group_nodes_by_country(proxies)
        country_groups = build_country_proxy_groups(grouped)
        country_names = [g["name"] for g in country_groups]
        kept = []
        for g in config.get("proxy-groups") or []:
            if g.get("name") in ("PROXY", "⚡ 自动优选", "🚀 故障转移", "♻️ 负载均衡"):
                kept.append(g)
        for g in kept:
            if g.get("name") == "PROXY":
                g["proxies"] = (["⚡ 自动优选", "🚀 故障转移", "♻️ 负载均衡"]
                                + country_names)
        config["proxy-groups"] = kept + country_groups
        out = header + "\n\n" + yaml.dump(_quote_yaml_scalars(config),
                                           allow_unicode=True,
                                           sort_keys=False)
        with open(path, "w", encoding="utf-8") as f:
            f.write(out)
        print(f"[CountryGroup] {path}: " +
              ", ".join(f"{k}:{len(v)}" for k, v in grouped.items()))
        return True
    except Exception as e:
        print(f"[CountryGroup] WARNING: regrouping {path} failed ({e}); "
              "leaving the file unchanged.")
        return False


if __name__ == "__main__":
    import sys
    ok = True
    for path in sys.argv[1:]:
        ok = regroup_clash_yaml(path) and ok
    # Always exit 0: a grouping failure must never break the deploy.
    sys.exit(0)
