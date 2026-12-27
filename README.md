# Claudes

claudes.dev: X görevlerini tamamlayan herkese sıra numaralı bir **Claudes** kartı (#0001, #0002…) veren site.

## Akış
1. X kullanıcı adı
2. @claudesdev'i takip et
3. Bildirimleri aç (profildeki zil)
4. Gönderiyi beğen
5. Repost
6. Gönderiye yorum yap (yorum kullanıcıya bırakılır)

Bitince kart gösterilir; "Share on X" ve "Save image" (PNG) butonları var. Her görevde "Done" butonu, görev X'te açıldıktan 4 saniye sonra aktif olur.

## Ayarlar (`wrangler.jsonc` → `vars`)
- `X_HANDLE`: X hesabı (claudesdev)
- `X_POST_ID`: görev gönderisinin numarası (gönderi linkindeki sayı)
- `MIN_TASK_MS`: görev açıldıktan sonra Done için beklenecek süre (ms)

`TURNSTILE_SECRET` Cloudflare panelinde **Secret** olarak durur; bu dosyaya yazılmaz.

## Veri
Sadece X kullanıcı adı, tamamlanan görevler ve kart numarası saklanır (Durable Object `Cards`, SQLite). Her X kullanıcı adı bir kart alabilir. Kart, tarayıcıda saklanan gizli bir anahtarla bu cihaza bağlıdır.

`Lobby` ve `Room` sınıfları eski sitenin verilerini silmemek için boş olarak duruyor.

## Geliştirme
```
npm install
npx wrangler dev
```
