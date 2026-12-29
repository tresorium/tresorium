# Podatek od wartości aktywów (OKI — Osobiste Konto Inwestycyjne)

> **Wersja robocza / informacyjna — nie stanowi porady podatkowej ani prawnej.**
> Tresorium pomaga obliczać, symulować i uzgadniać podatek od wartości aktywów zgromadzonych na Osobistym Koncie Inwestycyjnym (OKI) w Polsce. Oficjalne źródło pytań i odpowiedzi: [Ministerstwo Finansów — OKI w pytaniach i odpowiedziach](https://www.gov.pl/web/finanse/oki-w-pytaniach-i-odpowiedziach).

## 1. Podstawy prawne i polityka nazewnictwa (art. 20 i 31)

- **Ustawa z dnia 3 lipca 2026 r. o osobistych kontach inwestycyjnych** (Dz.U. 2026 poz. 1098).
- **Rozporządzenie / akty wykonawcze 2026** (Dz.U. 2026 poz. 1569).
- **Polityka nazewnictwa publicznego:** Z uwagi na ustawową ochronę oznaczeń zastrzeżonych w art. 20 i art. 31 ustawy, domyślną nazwą publiczną modułu w interfejsie i dokumentacji Tresorium jest neutralne określenie **„Podatek od wartości aktywów”** (EN: **„Asset value tax”**). Symbol `OKI` służy wyłącznie do technicznego i prawnego opisania reżimu podatkowego rachunku.

## 2. Najważniejsze zasady i brak limitu wpłat

W przeciwieństwie do IKE i IKZE:

- **Brak rocznego limitu wpłat i wypłat** — interfejs celowo nie wyświetla paska wykorzystania limitu wpłat.
- **Limity zwolnienia dotyczą średniej wartości aktywów jednego podatnika** (współdzielona widoczność portfela w gospodarstwie domowym nigdy nie łączy limitów małżonków):
  - **100 000 zł** — łączny limit zwolnienia dla podatnika w roku 2027 (część oszczędnościowa + część inwestycyjna kwalifikowana),
  - **25 000 zł** — podlimit dla części oszczędnościowej (gotówka, lokaty i detaliczne obligacje skarbowe kwalifikowane w tej grupie; nadwyżka powyżej 25 000 zł nie wykorzystuje części inwestycyjnej limitu 100 000 zł),
  - **Aktywa bez zwolnienia (`non_exempt`)** — w całości powiększają podstawę opodatkowania.
- **Stawka podatku i indeksacja:**
  - **2027 r.:** stawka ustawowa **0,85%** (podstawa opodatkowania i podatek są zaokrąglane do pełnych złotych w górę od 50 gr zgodnie z art. 63 § 1 Ordynacji podatkowej).
  - **Od 2028 r.:** stawka wyznaczana na podstawie stopy referencyjnej NBP obowiązującej w dniu **31 października** roku poprzedzającego: `max(0,10%, floor(19% × stopa_NBP do 0,01 pkt proc.))` (tj. `max(10 bp, floor(refBps × 19 / 100))`, bez zaokrąglania w górę). Brak opublikowanej serii makro zatrzymuje wyliczenie jako niekompletne (bez zgadywania).
  - **Od 2030 r.:** progi 100 000 zł i 25 000 zł podlegają indeksacji wskaźnikiem CPI (I–III kw. r/r) z zaokrągleniem **w dół do pełnych 100 zł** (`10 000` groszy), przy zachowaniu zasady niemalejącej wartości progów w przypadku deflacji.
- **Okres przed 2027 r. (`year < 2027`):** działa wyłącznie w **trybie symulacji** na parametrach roku 2027. Wynik symulacji nigdy nie otrzymuje statusu ostatecznego i nie może zostać dodany jako zobowiązanie podatkowe w Prognozie.

## 3. Dzienna wycena aktywów (art. 24) i obsługa luk

1. **Dzień wolny od sesji vs awaria danych:**
   - W soboty, niedziele oraz dni ustawowo wolne według kalendarza giełdowego wycena przenosi ostatni kurs zamknięcia (`sourceDay < day`), bez zgłaszania awarii.
   - Brak notowania na otwartej sesji lub brak kursu podatkowego NBP (Tabela A z dnia **D-1**) dla waluty obcej jest oznaczany jawnie jako awaria (`missing_codes`) i trafia do raportu **Data Health** (`VALUATION_GAP`).
2. **Alokacja wpłat i wypłat tego samego dnia (art. 23):**
   - Domyślnie dla wpłat i wypłat w tym samym dniu stosowana jest ustawowa korekta `W = Σ min(wpłaty_d, wypłaty_d)`, proporcjonalnie alokowana między grupy aktywów według ich rocznych sum wycen EOD.
   - Wyjątek dla funduszy inwestycyjnych z art. 23 ust. 5 wymaga jawnego udokumentowania podstawy prawnej i źródła w ustawieniach rachunku OKI.
3. **Transfer między instytucjami (granica D / D+1):**
   - Dotychczasowa instytucja wycenia aktywa do dnia granicznego `D` włącznie; instytucja przyjmująca rozpoczyna wycenę od dnia `D+1`.
4. **Prognoza w trakcie roku bieżącego:**
   - Jeśli rok podatkowy jeszcze trwa, opcjonalna prognoza (`forecast`) przenosi ostatnią obserwowaną wycenę **wyłącznie na przyszłe dni kalendarzowe** (do końca okresu posiadania w roku). Historyczne luki wycen nigdy nie są uzupełniane wstecz ani „na ślepo”.

## 4. Ostrzeżenie o mianowniku przy posiadaniu przez część roku

Dla rachunku prowadzonego krócej niż pełny rok kalendarzowy (np. otwartego w trakcie roku lub zamkniętego przed 31 grudnia) Tresorium oblicza i prezentuje równolegle oba warianty:

- **`annual`** — średnia dzielona przez liczbę dni kalendarzowych roku (`365` lub `366`),
- **`held`** — średnia dzielona przez liczbę dni posiadania rachunku w roku.

Gdy występuje posiadanie przez część roku (`warning: true`), raport **nie otrzymuje statusu ostatecznego** (`isFinal: false`, `status: "provisional"`) do czasu jednoznacznego potwierdzenia interpretacji mianownika przez Ministerstwo Finansów.

## 5. Sześć przykładów liczbowych Ministerstwa Finansów (rok 2027, stawka 0,85%)

Wszystkie 6 przykładów MF dla pełnego roku 2027 (stawka 0,85%, zaokrąglenie podstawy opodatkowania i podatku do pełnych złotych w górę od 50 gr zgodnie z art. 63 § 1 Ordynacji podatkowej) jest objętych testami regresyjnymi pakietu `@tresorium/country-packs` (`tests/fixtures/m3v2/oki-mf.json`):

| # | Średnia oszczędnościowa (S) | Średnia inwestycyjna (I) | Aktywa bez zwolnienia (N) | Podstawa opodatkowania | Podatek (0,85%) |
|---|----------------------------:|-------------------------:|--------------------------:|-----------------------:|----------------:|
| 1 | 25 000 zł | 75 000 zł | 0 zł | 0 zł | 0 zł |
| 2 | 26 000 zł | 0 zł | 0 zł | 1 000 zł | 9 zł |
| 3 | 25 000 zł | 77 000 zł | 0 zł | 2 000 zł | 17 zł |
| 4 | 25 750 zł | 80 250 zł | 0 zł | 6 000 zł | 51 zł |
| 5 | 30 000 zł | 80 000 zł | 20 000 zł | 30 000 zł | 255 zł |
| 6 | 0 zł | 110 000 zł | 0 zł | 10 000 zł | 85 zł |

*(W przykładzie 2: `1 000 zł × 0,85% = 8,50 zł`, co po zaokrągleniu do pełnych złotych zgodnie z art. 63 § 1 Ordynacji podatkowej daje **9 zł**. W przykładzie 4: nadwyżka oszczędności 750 zł + nadwyżka inwestycyjna 5 250 zł = 6 000 zł podstawy → **51 zł** podatku. W przykładzie 6: podatek **85 zł** należy się od nadwyżki średniej wartości aktywów również w przypadku straty ekonomicznej względem kosztu zakupu.)*

## 6. Oddzielenie od PIT-38 (art. 32) i dywidendy zagraniczne

- **Zyski i straty kapitałowe z rachunków OKI** są w pełni wyłączone ze zwykłego rozliczenia PIT-38 (`reason: "OKI_REGIME"`). Nie zwiększają przychodów, kosztów, podstawy opodatkowania ani strat do odliczenia w kolejnych latach w PIT-38.
- **Zagraniczny podatek u źródła (WHT) od dywidend na OKI** jest wykazywany jawnie i osobno (`foreignWithheld` w zestawieniu podatku od wartości aktywów oraz `isolatedForeignWithheldPlnMinor` w tabeli wyłączeń PIT-38). Nigdy nie zasila odliczenia podatku zagranicznego ani podstawy w zwykłym PIT-38.

## 7. Prywatne informacje OKI-IN, korekty i rachunki zewnętrzne

- Tabela `oki_statements` jest **ściśle prywatna** (`visibility = 'private'`, wymuszone na poziomie CHECK i PostgreSQL FORCE RLS). Żaden inny użytkownik przestrzeni (w tym współmałżonek ani obserwator) nie ma odczytu ani zapisu prywatnych informacji podatnika.
- **Wersjonowanie bez usuwania historii:** korekta informacji OKI-IN (`version = 2`, `supersedes_id -> v1`) zastępuje wersję poprzednią i zastępuje wyliczenie Tresorium dla dopasowanego rachunku — wartości **nigdy się nie sumują** (brak podwójnego liczenia). Różnica względem poprzedniej wersji oraz projekcji Tresorium jest wykazywana jawnie w zestawieniu i sygnalizowana w **Data Health**.
- **Wspólne rachunki OKI:** uzgodnienie prywatnej informacji z rachunkiem współdzielonym odbywa się wyłącznie po prywatnym identyfikatorze `(institution_ref, account_ref)` bez żadnego klucza obcego między zakresem prywatnym a współdzielonym.
- **Rachunki OKI poza przestrzenią (`external_manual`):** użytkownik może ręcznie dopisać średnie z zewnętrznego rachunku OKI prowadzonego poza Tresorium; są one łączone w jednej puli limitów podatnika razem z rachunkami w przestrzeni.

## 8. Termin płatności 31 maja i dobrowolne dodanie do Prognozy

- Ustawowy termin zapłaty podatku za rok `R` przypada na **31 maja roku `R + 1`** (np. za rok 2027 — do **2028-05-31**).
- Tresorium **nigdy nie dodaje automatycznie** płatności podatkowej do harmonogramu wydatków. Dopiero po jawnym potwierdzeniu użytkownika (`POST /api/v1/oki/:year/forecast` z `confirm: true`) zapisywany jest **dokładnie jeden** prywatny wpis w `flow_occurrences` na kwotę `-tax` PLN z terminem `${year + 1}-05-31`.
- Po zapisaniu korekty OKI-IN (np. zmiana podatku z 17 zł na 18 zł) ponowne zatwierdzenie **aktualizuje ten sam wpis** zamiast tworzyć duplikat. Wpis oznaczony wcześniej jako opłacony (`paid`) jest chroniony przed nadpisaniem.
