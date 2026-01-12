Param()

$body = @{ name = 'Test Product'; stock = 5; price = 10 } | ConvertTo-Json
Invoke-RestMethod -Uri 'http://localhost:4001/api/products' -Method POST -ContentType 'application/json' -Body $body -ErrorAction Stop | ConvertTo-Json -Depth 4