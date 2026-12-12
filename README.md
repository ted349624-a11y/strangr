# Claudes: Claude ile proje yapanlar için eşleşme ve ekip bulma

Cloudflare Workers üzerinde çalışır: https://claudes.dev

## Erken üyelik (X görevleri, isteğe bağlı)
Siteyi ve sohbeti herkes kullanabilir. Ana sayfadaki "Become an early member" bölümünden: X kullanıcı adı → @claudesdev takip → son gönderiyi beğen → RT → yorum (yorum metni kullanıcıya ait) → Solana cüzdan adresi.
- Her görev **25 puan** (toplam 100). Takip görevi sonradan eklendi: daha önce girmiş üyeler için ana sayfada isteğe bağlı bonus. Görevler sırayla, kart destesi gibi tek tek gelir.
- X'in ücretsiz API'si beğeni/RT/yorumu doğrulamadığı için **güven sistemi** kullanılır: görev X'te açıldıktan sonra en az 4 sn geçmeden onaylanamaz.
- Bitince **erken üye kartı** (#0001 gibi sıra numarası) gösterilir; X'te paylaşılabilir.
- **Liderlik tablosu:** `/api/leaderboard`, ilk 25 (sadece X kullanıcı adı, erken üye no ve puan; cüzdan asla gösterilmez).
- Gönderi linki: `wrangler.jsonc` → `X_POST_ID` (gönderi URL'sindeki sayı). Boşsa görevler `x.com/claudesdev` profiline yönlendirir.
- X kullanıcı adı ve cüzdan adresi benzersizdir (aynısı iki kez kaydedilemez). Kullanıcı adı doğrulanmaz (X ile giriş yok).

## Özellikler
- **Rol ve etiketlerle eşleşme:** 🛠️ proje yapıyorum / 🤝 katılmak istiyorum / 👀 keşfediyorum + en fazla 3 etiket.
  Proje sahibi ↔ katılmak isteyen ve ortak etiketler öncelikli; en fazla 6 saniye daha iyi eşleşme beklenir.
- **Pitch kartı:** proje adı, tek cümle, izinli sitelerden bir link (GitHub, claude.ai, X, Vercel…). Eşleşince karşı tarafa ilk bu gösterilir.
- **Karşılıklı iletişim takası:** iki taraf da Connect derse iletişim bilgileri gösterilir; tek taraflıysa hiçbir şey paylaşılmaz.
- **Puanlar:** sohbet başına +5, 3 dakika konuşana +20.
- Profil **sadece kullanıcının tarayıcısında** saklanır; sunucu yalnızca eşleşme ve sohbet süresince bellekte tutar.

## Mimari
- **`/ws` → Lobby** (tek Durable Object): sadece eşleştirme, online sayısı ve puan veritabanı.
- **`/room/:id` → Room** (her sohbete ayrı Durable Object): mesajlar, "yazıyor…", +5 / +20 puan.
  Yük binlerce odaya dağılır. Odalar boşta beklerken uyur (WebSocket Hibernation), sohbet bitince verisi silinir.
- **`public/`**: sayfa ve bayraklar (Workers Assets).

## Puan kuralları (`wrangler.jsonc` → `vars`)
| Değişken | Varsayılan | Anlamı |
|---|---|---|
| CHAT_POINTS | 5 | Her sohbet için. İki taraf da en az bir mesaj yazınca verilir. |
| BONUS_POINTS | 20 | Aynı sohbette belli süre konuşanlara ekstra puan. |
| BONUS_SECONDS | 180 | Bonus için gereken süre (saniye). |
| BLOCK_SAME_IP | true | Aynı IP'den gelen iki kişiyi eşleştirmez (puan kasmayı önler). |

## Bot koruması
- **Cloudflare Turnstile:** sayfa açılınca görünmez bir insan kontrolü yapılır; jeton `/ws` bağlantısında Worker tarafından doğrulanır.
  Odalara sadece lobiden alınan biletle girilebildiği için bütün sohbet korunur.
- Site key `public/index.html` içinde (`TURNSTILE_SITEKEY`). Secret key Worker'da **Secret** olarak `TURNSTILE_SECRET` adıyla tanımlı olmalı.
  Tanımlı değilse kontrol atlanır (site kilitlenmesin diye).
- Ek olarak Cloudflare panelinden **Bot Fight Mode** açılabilir.

## Gizlilik: neler saklanıyor?
- **Saklananlar:** puanlar, X kullanıcı adı, görev durumu, Solana cüzdan adresi ve erken üye numarası (Lobby'nin SQLite'ında, anonim kimliğin SHA-256 özeti ile).
- **Mesajlar** yalnızca karşı tarafa iletilir, hiçbir yere yazılmaz.
- **IP ve ülke** sadece bağlantı açıkken bellekte durur.
- **Workers logları kapalı.**
- **Tek harici istek Turnstile** (challenges.cloudflare.com, yine Cloudflare). Bayraklar `public/flags/` içinden gelir (flag-icons, MIT lisansı), yazı tipi cihazın kendi fontudur.

## Geliştirme
```
npm install
npx wrangler dev        # http://localhost:8787
```
`main` dalına yapılan her push, Cloudflare Workers Builds ile otomatik yayına alınır.

## Ölçek ve maliyet
- Ücretsiz plan: günde 100.000 istek (WebSocket mesajları 20'ye 1 sayılır). Aynı anda yaklaşık 100-200 aktif kullanıcıya gün boyu yeter.
- Binlerce eş zamanlı kullanıcı için Workers Paid planı (ayda 5 dolar) gerekir. Kod tarafında değişiklik gerekmez.
