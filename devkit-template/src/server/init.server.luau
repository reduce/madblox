local ReplicatedStorage = game:GetService("ReplicatedStorage")

local Example = require(ReplicatedStorage:WaitForChild("Example"))

print(`[madblox-devkit] server starting: {Example.message()}`)
