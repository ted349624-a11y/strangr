# Strangr — rastgele yabancıyla sohbet + puan sistemi

## Çalıştırma
```
npm install
npm start          # http://localhost:3000
```

## Puan kuralları (server.js'in başından ya da ortam değişkenleriyle değişir)
| Değişken | Varsayılan | Anlamı |
|---|---|---|
| CHAT_POINTS | 5 | Her sohbet için verilen puan. İki taraf da en az bir mesaj yazınca verilir, böylece boş skip'lerle puan kasılamaz. |
| BONUS_POINTS | 20 | Aynı sohbette belli bir süre konuşanlara verilen ekstra puan. |
| BONUS_SECONDS | 180 | Bonus için gereken süre (saniye). |
| BLOCK_SAME_IP | true | Aynı IP'den gelen iki kişiyi eşleştirmez (iki sekme açıp puan kasmayı önler). Lokalde test ederken `false` yapın. |

Puanlar sunucu tarafında hesaplanır ve `data/points.json` dosyasında tutulur. Tarayıcı bunları değiştiremez.
Kullanıcı kimliği tarayıcıda (localStorage) saklanır. Kayıt gerekmez.

## Ülke bayrağı
- Cloudflare arkasındaysa `CF-IPCountry` başlığı kullanılır.
- Değilse `geoip-lite` ile IP'den ülke bulunur.
- Bayrak görselleri flagcdn.com'dan gelir. Yüklenmezse emoji bayrağa düşer.
- Lokalde (localhost) ülke bilinmediği için 🌍 görünür.

## Yayına alma
Kalıcı Node sunucusu ve WebSocket destekleyen bir yer gerekir: Railway, Render, Fly.io ya da bir VPS.
Önüne Cloudflare koyarsanız bayraklar en doğru şekilde gelir.
Çok sayıda kullanıcı için puanları JSON dosyası yerine Redis veya Postgres'e taşıyın.

## Sonraki adım (kripto)
Puanlar şu an anonim tarayıcı kimliğine bağlı. Kripto entegrasyonu için:
cüzdan bağlama (Phantom) → puanları cüzdan adresine bağlama → puanları token'a çevirme veya ödül dağıtımı.
