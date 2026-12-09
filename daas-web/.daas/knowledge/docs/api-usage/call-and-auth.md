# 已发布数据 API 调用与鉴权指南

API 状态变为 `PUBLISHED` 后，调用方按以下方式发起 HTTP 请求。

## 1. 必传请求头（Headers）
平台内部前端或服务调用数据 API 时，需要在 HTTP 请求头中携带以下两项鉴权与空间信息（与主站统一拦截器一致）：

| 请求头名称 | 必填 | 说明 |
| --- | --- | --- |
| `id_token` | 是 | 当前登录用户的 JWT 凭证（浏览器端从 Cookie `id_token` 获取） |
| `spaceId` | 是 | 目标 API 所属的业务空间 ID（如 `101`） |

## 2. 参数传递规范
- **参数名大小写敏感**：例如接口定义为 `startMonth`，传 `start_month` 会触发 `DAAS-4001` 报错。
- **GET 请求**：所有查询参数通过 URL Query String 传递（记得做 URL 编码）。

## 3. 调用示例

### curl 示例
```bash
curl -X GET "https://daas.company.example/api/data/api_order_monthly?startMonth=2026-06" \
  -H "id_token: <你的id_token>" \
  -H "spaceId: 101" \
  -H "Accept: application/json"
```

### Python 示例
```python
import requests

resp = requests.get(
    "https://daas.company.example/api/data/api_order_monthly",
    params={"startMonth": "2026-06"},
    headers={"id_token": "<你的id_token>", "spaceId": "101"},
    timeout=5,
)
print(resp.json())
```
